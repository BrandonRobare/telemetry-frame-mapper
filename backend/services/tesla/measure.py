"""The drives of a Tesla session, the measurement of one drive's timing and the saved window.

The stored evidence holds positions. It stays in the database and nothing here returns it.
A location is never part of a message.
"""

from __future__ import annotations

import base64
import hashlib
import json
import sys
import threading
import zlib
from array import array
from dataclasses import asdict
from datetime import UTC, datetime
from functools import lru_cache

from sqlalchemy import exists, func, or_, select
from sqlalchemy.orm import Session as DBSession

from backend.db.models import JobQueueEntry, TeslaCapture, TeslaDrive
from backend.services.job_queue import (
    LIVE_JOB_STATUSES,
    TESLA_INSPECT,
    TESLA_MEASURE,
    JobNonRetryableError,
    register_handler,
)
from backend.services.tesla import inventory, store, sync
from backend.services.tesla.telemetry import EvidenceError

# The longest window a save computes. A request has to answer in a couple of seconds.
MAX_SAVED_WINDOW_US = 300_000_000

# Bounds on what is decompressed, far above what the inventory's limits lead to.
_MAX_MANIFEST = 512 * 1024**2
_MAX_CLIP = 32 * 1024**2
_MAX_MEASUREMENT = 128 * 1024**2
_MAX_REPORT = 128 * 1024**2
_DAMAGED = (
    zlib.error,
    ValueError,
    KeyError,
    TypeError,
    IndexError,
    AttributeError,
    ArithmeticError,
    RecursionError,
)

INSPECT_AGAIN = "The list of clips cannot be read. Inspect the session again."
MEASURE_AGAIN = "The stored measurement cannot be used. Measure this drive again."


class Unreadable(ValueError):
    """Something stored cannot be used. The message says what to do."""


class Stale(ValueError):
    """The measurement the client was looking at is not the current one."""


def _pack(raw: bytes) -> bytes:
    return zlib.compress(raw)


def _unpack(blob: bytes, limit: int) -> bytes:
    stream = zlib.decompressobj()
    raw = stream.decompress(blob, limit)
    if not stream.eof:
        raise ValueError("stored data is cut off or too large")
    return raw


def _json(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


# ---- drives ----


@lru_cache(maxsize=1)  # reading 500 minutes of frame times takes a second or so
def _split(blob: bytes) -> dict[str, sync.CaptureManifest]:
    body = json.loads(_unpack(blob, _MAX_MANIFEST))
    manifest = inventory.CaptureManifest.from_dict(body)
    return {drive.digest: drive for drive in sync.split_drives(manifest)}


def drives(capture: TeslaCapture) -> dict[str, sync.CaptureManifest]:
    """digest -> drive of the stored manifest; empty before the first inspection."""
    if capture.manifest is None:
        return {}
    if capture.schema_version != inventory.SCHEMA_VERSION:
        raise Unreadable(INSPECT_AGAIN)
    try:
        return _split(capture.manifest)
    except _DAMAGED:
        raise Unreadable(INSPECT_AGAIN) from None


def _current(row: TeslaDrive) -> bool:
    return (row.manifest_version, row.sync_version) == (
        inventory.SCHEMA_VERSION,
        sync.SCHEMA_VERSION,
    )


def state(db: DBSession, row: TeslaDrive | None, readable: bool = True) -> tuple[str, str | None]:
    """(state of the last measurement, why it did not finish)."""
    job = db.get(JobQueueEntry, row.job_id) if row is not None and row.job_id else None
    status, error = store.job_state(job, "measurement", "not_measured")
    stored = row is not None and row.measurement is not None
    if status in ("complete", "not_measured") and stored:
        if not (readable and _current(row)):
            return "measure_again", MEASURE_AGAIN
        return "complete", None
    return ("not_measured", None) if status == "complete" else (status, error)


def read_measurement(row: TeslaDrive | None) -> dict | None:
    """The stored alignments and clocks, or None when there are none this version can read."""
    if row is None or row.measurement is None or not _current(row):
        return None
    try:
        raw = _unpack(row.alignments, _MAX_MEASUREMENT)
        return json.loads(raw) if _sha(raw) == row.measurement else None
    except _DAMAGED:
        return None


def read_window(row: TeslaDrive | None) -> dict | None:
    """The saved window as it is answered: no frame lists and no pairing."""
    if row is None or row.window_report is None:
        return None
    try:
        report = json.loads(_unpack(row.window_report, _MAX_REPORT))
        return {
            "start_us": report["start_us"],
            "end_us": report["end_us"],
            "status": report["status"],
            "reasons": report["reasons"],
            "holes": [{"role": c["role"], "holes": c["holes"]} for c in report["cameras"]],
            "eligibility": report["eligibility"],
            "digest": report["digest"],
            # A window from before v4.0.0 also holds the answer for a solver that is gone, so the
            # digest that a build works out would not match.
            "measurement_current": row.window_measurement == row.measurement
            and [e["solver"] for e in report["eligibility"]] == [sync.SOLVER],
            "frames_stored": True,
        }
    except _DAMAGED:
        return None


# ---- the job ----


def start(db: DBSession, session_id: int, digest: str) -> int | None:
    """Queue a measurement; None while this drive is measured or the session inspected.

    As for an inspection, the job and the claim are one transaction and the claim is one
    conditional UPDATE.
    """
    job = JobQueueEntry(
        job_type=TESLA_MEASURE,
        target_id=session_id,
        payload_json=json.dumps({"session_id": session_id, "digest": digest}),
    )
    db.add(job)
    db.flush()  # takes the write lock, so the reads below see what others committed
    if db.get(TeslaDrive, (session_id, digest)) is None:
        db.add(TeslaDrive(session_id=session_id, digest=digest))
        db.flush()
    live = select(JobQueueEntry.id).where(
        JobQueueEntry.job_type == TESLA_MEASURE, JobQueueEntry.status.in_(LIVE_JOB_STATUSES)
    )
    inspecting = exists().where(
        JobQueueEntry.job_type == TESLA_INSPECT,
        JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
        JobQueueEntry.target_id == session_id,
    )
    claimed = (
        db.query(TeslaDrive)
        .filter(
            TeslaDrive.session_id == session_id,
            TeslaDrive.digest == digest,
            or_(TeslaDrive.job_id.is_(None), TeslaDrive.job_id.not_in(live)),
            ~inspecting,
        )
        .update({"job_id": job.id}, synchronize_session=False)
    )
    if not claimed:
        db.rollback()
        return None
    job_id = job.id
    db.commit()
    return job_id


def _save(db: DBSession, job_id: int, session_id: int, digest: str, evidence, found) -> None:
    """Store the measurement and finish the job together, unless the job was cancelled."""
    alignments, clocks = found
    chunks, index, offset = [], {}, 0
    for clip in evidence.clips:
        chunk = _pack(clip.encode())
        index[clip.clip_id] = [offset, len(chunk)]
        chunks.append(chunk)
        offset += len(chunk)
    raw = _json(
        {
            "alignments": alignments.to_json(),
            "clocks": [asdict(clock) for clock in clocks],
            "chunks": index,
        }
    )
    values = {
        "evidence": b"".join(chunks),
        "alignments": _pack(raw),
        "measurement": _sha(raw),
        "manifest_version": inventory.SCHEMA_VERSION,
        "sync_version": sync.SCHEMA_VERSION,
    }
    finished = (
        db.query(JobQueueEntry)
        .filter(JobQueueEntry.id == job_id, JobQueueEntry.status == "running")
        .update(
            {"status": "completed", "completed_at": datetime.now(UTC)}, synchronize_session=False
        )
    )
    stored = finished and (
        db.query(TeslaDrive)
        .filter(
            TeslaDrive.session_id == session_id,
            TeslaDrive.digest == digest,
            TeslaDrive.job_id == job_id,
        )
        .update(values, synchronize_session=False)
    )
    if stored:
        db.commit()
    else:
        db.rollback()


def _measure(selection: store.Selection, drive, cancel: threading.Event):
    store.confirm(selection)
    try:
        files = inventory.resolve_files(selection.root or list(selection.files))
        evidence = sync.collect_evidence(drive, files, cancel=cancel.is_set)
    except inventory.CaptureError:
        store.confirm(selection)  # a drive pulled part way through is the better explanation
        raise
    store.confirm(selection)
    return evidence, sync.align_groups(drive, evidence, cancel=cancel.is_set)


def _run_measurement(entry: JobQueueEntry, db: DBSession, cancel: threading.Event) -> None:
    job_id, session_id = entry.id, entry.target_id
    try:
        digest = json.loads(entry.payload_json)["digest"]
        capture = db.get(TeslaCapture, session_id)
        row = db.get(TeslaDrive, (session_id, digest))
        if capture is None or row is None or row.job_id != job_id:
            raise store.MediaError("The drive this measurement was for is gone.")
        selection = store.Selection.from_json(capture.selection_json)
        drive = drives(capture).get(digest)
        db.rollback()  # hold no transaction while reading the recordings
        if drive is None:
            raise store.MediaError("This drive has changed. Inspect the session again.")
        evidence, found = _measure(selection, drive, cancel)
        _save(db, job_id, session_id, digest, evidence, found)
    except inventory.InspectionCancelled:
        return
    except (store.MediaError, inventory.CaptureError, Unreadable) as exc:
        raise JobNonRetryableError(str(exc)) from None
    except Exception as exc:  # noqa: BLE001 - reported without its text
        raise JobNonRetryableError(f"The measurement failed ({type(exc).__name__}).") from None


register_handler(TESLA_MEASURE, _run_measurement)


# ---- the window ----


def _evidence(db: DBSession, row: TeslaDrive, stored: dict, drive, clip_ids) -> sync.Evidence:
    """Only the named clips are read from the database and unpacked."""
    proofs = []
    for clip_id in clip_ids:
        if clip_id not in stored["chunks"]:
            continue
        offset, length = stored["chunks"][clip_id]
        chunk = db.scalar(
            select(func.substr(TeslaDrive.evidence, offset + 1, length)).where(
                TeslaDrive.session_id == row.session_id, TeslaDrive.digest == row.digest
            )
        )
        proofs.append(sync.ClipEvidence.decode(_unpack(chunk, _MAX_CLIP)))
    return sync.Evidence(drive.digest, tuple(proofs))


def compute_window(
    db: DBSession, row: TeslaDrive, stored: dict, drive, start_us: int, end_us: int
) -> tuple[sync.SyncReport, sync.Evidence]:
    """A window of a drive from its stored measurement, and the evidence it rests on."""
    try:
        alignments = sync.Alignments.from_json(stored["alignments"])
        wanted = sync.window_clips(drive, alignments, start_us, end_us)
        evidence = _evidence(db, row, stored, drive, wanted)
        report = sync.align_window(
            drive, start_us, end_us, evidence=evidence, alignments=alignments
        )
    except sync.WindowError:
        raise
    except (*_DAMAGED, EvidenceError):
        raise Unreadable(MEASURE_AGAIN) from None
    return report, evidence


def save_window(
    db: DBSession, session_id: int, drive, start_us: int, end_us: int, measurement: str
) -> TeslaDrive:
    """Compute the window from the stored measurement and keep it. Reads no recording.

    Raises ``sync.WindowError`` for a range that cannot be, ``Stale`` and ``Unreadable``.
    """
    digest = drive.digest
    row = db.get(TeslaDrive, (session_id, digest))
    if row is None or row.measurement is None:
        raise Stale("This drive has not been measured yet. Measure it first.")
    if row.measurement != measurement:
        raise Stale("The drive was measured again since. Reload and choose the window again.")
    stored = read_measurement(row)
    if stored is None:
        raise Unreadable(MEASURE_AGAIN)
    if end_us - start_us > MAX_SAVED_WINDOW_US:
        raise sync.WindowError(
            f"the window is longer than {MAX_SAVED_WINDOW_US // 60_000_000} minutes"
        )
    report, _ = compute_window(db, row, stored, drive, start_us, end_us)
    saved = (
        db.query(TeslaDrive)
        .filter(
            TeslaDrive.session_id == session_id,
            TeslaDrive.digest == digest,
            TeslaDrive.measurement == measurement,
        )
        .update(
            {
                "window_start_us": start_us,
                "window_end_us": end_us,
                "window_report": _pack(report.to_json().encode()),
                "window_digest": report.digest,
                "window_measurement": measurement,
            },
            synchronize_session=False,
        )
    )
    if not saved:
        db.rollback()
        raise Stale("The drive was measured again since. Reload and choose the window again.")
    db.commit()
    db.refresh(row)
    return row


def read_window_frames(
    row: TeslaDrive, role: str = "front"
) -> tuple[int, int, list[tuple[str, int, int]]]:
    """(start, end, (clip ID, native ID, time) of one camera's frames) of the saved window.

    The times are the ones the window was saved with, so there is no second clock.
    """
    if not _current(row):
        raise Unreadable(MEASURE_AGAIN)
    try:
        report = json.loads(_unpack(row.window_report, _MAX_REPORT))
        start = report["start_us"]
        camera = next((c for c in report["cameras"] if c["role"] == role), None)
        frames = []
        if camera is not None:
            ids = [(c, n) for c, first, end, _ in camera["segments"] for n in range(first, end)]
            times = array("I", base64.b64decode(camera["times"]))
            if sys.byteorder == "big":
                times.byteswap()
            frames = [(c, n, start + t) for (c, n), t in zip(ids, times, strict=True)]
        return start, report["end_us"], frames
    except _DAMAGED:
        raise Unreadable(MEASURE_AGAIN) from None
