"""The private half of a Tesla session: the chosen files, their inspection and its manifest.

Recordings are only ever read. A location is checked against ``tesla.media_roots`` when it
is chosen and again when it is opened. Nothing here may put a location in a message.
"""

from __future__ import annotations

import json
import os
import secrets
import threading
import time
import zlib
from collections.abc import Collection
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import exists, or_, select
from sqlalchemy.orm import Session as DBSession

from backend.core.config import get_config, get_tesla_config
from backend.core.paths import confine_path
from backend.db.models import JobQueueEntry, TeslaCapture, TeslaDrive
from backend.services.delete_guard import DeleteBlocked
from backend.services.job_queue import (
    INTERRUPTED,
    LIVE_JOB_STATUSES,
    TESLA_INSPECT,
    TESLA_MEASURE,
    TESLA_SCENE,
    JobNonRetryableError,
    register_handler,
)
from backend.services.tesla import inventory, sync

SELECTION_TTL_S = 15 * 60
MAX_SELECTIONS = 8
MAX_SELECTED_FILES = inventory.MAX_CLIPS

NO_ROOTS = (
    "No folder is allowed for dashcam recordings yet. Add tesla.media_roots to config.yaml, "
    "for example a list holding the folder that contains your TeslaCam folder."
)
NOT_ALLOWED = (
    "Choose a folder or files that exist inside a folder listed in tesla.media_roots in "
    "config.yaml, and outside the app's own storage folders."
)
NOT_CONNECTED = "The drive or folder with these recordings is not connected."


class MediaError(ValueError):
    """The recordings cannot be used. The message holds no location."""


@dataclass(frozen=True)
class Selection:
    """A folder, or a list of files. Real paths, hidden from repr."""

    root: str | None = field(default=None, repr=False)
    files: tuple[str, ...] = field(default=(), repr=False)

    def to_json(self) -> str:
        return json.dumps({"root": self.root, "files": list(self.files)})

    @classmethod
    def from_json(cls, text: str) -> Selection:
        data = json.loads(text)
        return cls(data["root"], tuple(data["files"]))


def _inside(path: str, folder: str) -> bool:
    try:
        confine_path(Path(path), Path(folder), allow_root=True)
    except (OSError, RuntimeError, ValueError):
        return False
    return True


def _apart_from_storage(path: str) -> bool:
    """Neither inside nor around any of the app's storage folders."""
    cfg = get_config()
    storage = (cfg.imports_dir, cfg.processed_dir, cfg.exports_dir, cfg.data_dir)
    return not any(_inside(path, folder) or _inside(folder, path) for folder in storage)


def _allowed(path: str, roots: list[str]) -> bool:
    return any(_inside(path, root) for root in roots) and _apart_from_storage(path)


def _media_roots() -> list[str]:
    roots = get_tesla_config()["media_roots"]
    if not roots:
        raise MediaError(NO_ROOTS)
    return [os.path.expanduser(root) for root in roots]


def _real(text: str, roots: list[str]) -> str:
    path = Path(os.path.expanduser(text))  # roots may be written with ~ in config.yaml
    if "\0" in text or not path.is_absolute() or ".." in path.parts:
        raise MediaError(NOT_ALLOWED)
    # Containment before existence, so a location outside says nothing about what is there.
    for root in roots:
        try:
            real = str(confine_path(path, Path(root), allow_root=True))
        except (OSError, RuntimeError, ValueError):
            continue
        if _apart_from_storage(real):
            return real
    raise MediaError(NOT_ALLOWED)


def choose(folder: str | None, files: list[str] | None) -> Selection:
    """Check a folder or a list of files that the user picked, links resolved."""
    roots = _media_roots()
    if (folder is None) == (not files):
        raise MediaError("Choose either one folder or a list of files.")
    if folder is not None:
        root = _real(folder, roots)
        if not os.path.isdir(root):
            raise MediaError(NOT_ALLOWED)
        return Selection(root=root)
    real = tuple(sorted({_real(item, roots) for item in files}))
    if not all(os.path.isfile(item) for item in real):
        raise MediaError(NOT_ALLOWED)
    return Selection(files=real)


def confirm(selection: Selection) -> None:
    """Before opening: still connected, still allowed, and no folder swapped for a link."""
    roots = _media_roots()
    folders = {selection.root} if selection.root else {os.path.dirname(f) for f in selection.files}
    for folder in folders:
        if not os.path.isdir(folder):
            raise MediaError(NOT_CONNECTED)
        if os.path.realpath(folder) != folder or not _allowed(folder, roots):
            raise MediaError(NOT_ALLOWED)


def media_available(selection: Selection) -> bool:
    try:
        confirm(selection)
    except (MediaError, OSError):
        return False
    return True


# ---- short-lived selections, in memory only ----

_selections: dict[str, tuple[float, Selection]] = {}
_selections_lock = threading.Lock()


def remember_selection(selection: Selection) -> str:
    token = secrets.token_urlsafe(24)
    with _selections_lock:
        now = time.monotonic()
        for old in [key for key, (expires, _) in _selections.items() if expires <= now]:
            del _selections[old]
        while len(_selections) >= MAX_SELECTIONS:
            del _selections[next(iter(_selections))]  # the oldest
        _selections[token] = (now + SELECTION_TTL_S, selection)
    return token


def take_selection(token: str) -> Selection | None:
    """One use. None when unknown, used or expired, without saying which."""
    with _selections_lock:
        expires, selection = _selections.pop(token, (0.0, None))
    return selection if expires > time.monotonic() else None


# ---- inspection ----


def start_inspection(db: DBSession, session_id: int) -> int | None:
    """Queue an inspection; None when one, or a measurement, is live. Commits or rolls back.

    The job and the claim on the capture are one transaction, and the claim is one
    conditional UPDATE, so two connections cannot both win.
    """
    job = JobQueueEntry(
        job_type=TESLA_INSPECT,
        target_id=session_id,
        payload_json=json.dumps({"session_id": session_id}),
    )
    db.add(job)
    db.flush()
    live = select(JobQueueEntry.id).where(
        JobQueueEntry.job_type == TESLA_INSPECT, JobQueueEntry.status.in_(LIVE_JOB_STATUSES)
    )
    measuring = exists().where(
        JobQueueEntry.job_type == TESLA_MEASURE,
        JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
        JobQueueEntry.target_id == session_id,
    )
    claimed = (
        db.query(TeslaCapture)
        .filter(
            TeslaCapture.session_id == session_id,
            or_(TeslaCapture.job_id.is_(None), TeslaCapture.job_id.not_in(live)),
            ~measuring,
        )
        .update({"job_id": job.id}, synchronize_session=False)
    )
    if not claimed:
        db.rollback()
        return None
    job_id = job.id
    db.commit()
    return job_id


_BLOCKS_DELETE = {
    TESLA_INSPECT: "being inspected. Cancel the inspection under Clips",
    TESLA_MEASURE: "having a drive measured. Cancel the measurement",
    TESLA_SCENE: "having a scene built. Cancel the build",
}


def refuse_if_inspecting(db: DBSession, session_ids: Collection[int]) -> None:
    """Refuse a delete while an inspection, a measurement or a scene is queued or running.

    One queued between this check and the delete is harmless: it finds no capture of its
    own, stores nothing and fails.
    """
    busy = (
        db.query(JobQueueEntry.target_id, JobQueueEntry.job_type)
        .filter(
            JobQueueEntry.job_type.in_(_BLOCKS_DELETE),
            JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
            JobQueueEntry.target_id.in_(session_ids),
        )
        .first()
    )
    if busy:
        raise DeleteBlocked(
            f"Session {busy[0]} is {_BLOCKS_DELETE[busy[1]]} or wait for it to finish; "
            "nothing was deleted.",
            [],
        )


def finished_jobs(db: DBSession, session_id: int) -> list[JobQueueEntry]:
    """The ended inspections, measurements and builds of a drive, to delete with it."""
    return (
        db.query(JobQueueEntry)
        .filter(
            JobQueueEntry.job_type.in_(_BLOCKS_DELETE),
            JobQueueEntry.status.not_in(LIVE_JOB_STATUSES),
            JobQueueEntry.target_id == session_id,
        )
        .all()
    )


def job_state(job: JobQueueEntry | None, what: str, none: str) -> tuple[str, str | None]:
    """(state of a session's job, why it did not finish)."""
    if job is None:
        return none, None
    if job.status == "completed":
        return "complete", None
    if job.status == "failed" and job.error_msg in INTERRUPTED:
        return "interrupted", f"The app stopped during the {what}. Start it again."
    return job.status, job.error_msg


def inspection_state(db: DBSession, capture: TeslaCapture) -> tuple[str, str | None]:
    """(state of the last inspection, why it did not finish)."""
    job = db.get(JobQueueEntry, capture.job_id) if capture.job_id else None
    return job_state(job, "inspection", "not_inspected")


def pack_manifest(manifest: inventory.CaptureManifest) -> bytes:
    body = json.dumps(manifest.to_dict(frames=True), sort_keys=True, separators=(",", ":"))
    return zlib.compress(body.encode())


def read_manifest(capture: TeslaCapture) -> dict | None:
    """The stored manifest, or None when there is none this version can read."""
    if capture.manifest is None or capture.schema_version != inventory.SCHEMA_VERSION:
        return None
    try:
        return json.loads(zlib.decompress(capture.manifest))
    except (zlib.error, ValueError):
        return None


def _save(db: DBSession, session_id: int, job_id: int, manifest) -> None:
    """Store the manifest and finish the job together, unless the job was cancelled."""
    finished = (
        db.query(JobQueueEntry)
        .filter(JobQueueEntry.id == job_id, JobQueueEntry.status == "running")
        .update(
            {"status": "completed", "completed_at": datetime.now(UTC)}, synchronize_session=False
        )
    )
    stored = finished and (
        db.query(TeslaCapture)
        .filter(TeslaCapture.session_id == session_id, TeslaCapture.job_id == job_id)
        .update(
            {
                "manifest": pack_manifest(manifest),
                "schema_version": manifest.schema_version,
                "digest": manifest.digest,
            },
            synchronize_session=False,
        )
    )
    if stored:
        _forget_drives(db, session_id, manifest)
        db.commit()
    else:
        db.rollback()


def _forget_drives(db: DBSession, session_id: int, manifest) -> None:
    """Drop what was kept for drives that the new manifest no longer has."""
    kept = [drive.digest for drive in sync.split_drives(manifest)]
    db.query(TeslaDrive).filter(
        TeslaDrive.session_id == session_id, TeslaDrive.digest.not_in(kept)
    ).delete(synchronize_session=False)


def _run_inspection(entry: JobQueueEntry, db: DBSession, cancel: threading.Event) -> None:
    job_id, session_id = entry.id, entry.target_id
    try:
        capture = db.get(TeslaCapture, session_id)
        if capture is None or capture.job_id != job_id:
            raise MediaError("The session this inspection was for is gone.")
        selection = Selection.from_json(capture.selection_json)
        db.rollback()  # hold no transaction while reading the recordings
        confirm(selection)
        manifest = inventory.inspect_capture(
            selection.root or list(selection.files), cancel=cancel.is_set
        )
        confirm(selection)  # a drive pulled part way through would leave half a manifest
        _save(db, session_id, job_id, manifest)
    except inventory.InspectionCancelled:
        return
    except (MediaError, inventory.CaptureError) as exc:
        raise JobNonRetryableError(str(exc)) from None
    except Exception as exc:  # noqa: BLE001 - reported without its text
        # The exception's own text may quote a location, so only its type is kept.
        raise JobNonRetryableError(f"The inspection failed ({type(exc).__name__}).") from None


register_handler(TESLA_INSPECT, _run_inspection)
