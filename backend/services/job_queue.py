"""Persistent SQLite-backed job queue for resource-heavy async work.

Replaces thread-per-job spawning with a durable queue that survives API
restarts.  A single background worker thread drains the queue, enforcing
GPU and concurrency caps so that only one heavy job runs at a time.

Jobs for different types (reconstruction, mesh, flythrough, comparison)
can run concurrently if they don't contend for the same resource, but the
default cap is 1 for GPU-bound work.  Failed jobs are retried up to
configured max_attempts.
"""

from __future__ import annotations

import json
import logging
import sys
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from enum import StrEnum
from pathlib import Path

from backend.db.database import SessionLocal
from backend.db.models import JobQueueEntry

logger = logging.getLogger(__name__)

# Job types — dispatch keys that map to handler functions.
RECONSTRUCTION = "reconstruction"
MESH_EXPORT = "mesh_export"
FLYTHROUGH_RENDER = "flythrough_render"
SESSION_COMPARISON = "session_comparison"
SEMANTIC_LABELING = "semantic_labeling"
ORTHOMOSAIC_EXPORT = "orthomosaic_export"
TESLA_INSPECT = "tesla_inspect"
TESLA_MEASURE = "tesla_measure"
TESLA_SCENE = "tesla_scene"

# Job types that contend for the GPU — the drain loop runs one of these at a time.
GPU_JOB_TYPES = frozenset(
    {RECONSTRUCTION, MESH_EXPORT, FLYTHROUGH_RENDER, SEMANTIC_LABELING, TESLA_SCENE}
)

_RUNNING_JOBS: set[int] = set()
_RUNNING_LOCK = threading.Lock()

# Callback registry: job_type → handler(job_entry, db_session)
_handlers: dict[str, Callable] = {}
_recoveries: dict[str, Callable] = {}  # job_type → cleanup(db_session) at startup

# Worker control
_worker: threading.Thread | None = None
_cancel_events: dict[int, threading.Event] = {}
_shutdown = threading.Event()
_lock_fh = None  # OS file lock guaranteeing a single drain worker across processes

# Configurable caps
_max_concurrent_gpu: int = 1  # Only one GPU job at a time


# The status vocabulary. These enums are the only place it is written down: the sets
# below come from them, and response_schemas publishes them in OpenAPI, where the
# frontend's types come from. The live-session index in db/models.py and its migration
# keep SQL copies, which test_database.py checks against LIVE_RECONSTRUCTION_STATUSES.
class LiveReconstructionStatus(StrEnum):
    """A run still in flight: queued, training here or remotely, or stopping."""

    PENDING = "pending"
    RUNNING_COLMAP = "running_colmap"
    RUNNING_GSPLAT = "running_gsplat"
    RUNNING_REMOTE = "running_remote"
    CANCELLING = "cancelling"


class FinishedReconstructionStatus(StrEnum):
    """A run nothing is working on; 'archived' means a storage policy moved its splat."""

    COMPLETE = "complete"
    FAILED = "failed"
    CANCELLED = "cancelled"
    ARCHIVED = "archived"


class LiveJobStatus(StrEnum):
    """Unfinished queue entries, comparisons, and mesh/flythrough/semantic/ortho outputs."""

    PENDING = "pending"
    RUNNING = "running"


class FinishedJobStatus(StrEnum):
    """Finished queue entries. Their targets say 'complete' instead of 'completed'."""

    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


LIVE_RECONSTRUCTION_STATUSES = frozenset(s.value for s in LiveReconstructionStatus)
LIVE_JOB_STATUSES = frozenset(s.value for s in LiveJobStatus)

# Jobs that track their state in ``<prefix>_status`` and ``<prefix>_error`` on the
# reconstruction, not in its own status.
_OUTPUT_COLUMN_PREFIXES = {
    MESH_EXPORT: "mesh",
    FLYTHROUGH_RENDER: "flythrough",
    SEMANTIC_LABELING: "semantic",
    ORTHOMOSAIC_EXPORT: "ortho",
}

# Recorded on a local job that was running when the app stopped.
ORPHANED_BY_RESTART = "The app closed while this was running. Start it again."
# The same, as versions before 4.5 saved it.
INTERRUPTED = (ORPHANED_BY_RESTART, "Worker restart — job was orphaned by previous shutdown")
# Recorded when a handler returns while its entry still reads 'running'.
HANDLER_RETURNED_WITHOUT_TERMINAL_STATE = (
    "Job handler returned without reaching a terminal state"
)


class JobNonRetryableError(RuntimeError):
    """A handler failure that should be recorded without re-queuing the job."""


def register_handler(job_type: str, handler: Callable, *, recover: Callable | None = None) -> None:
    """Register a callable to execute when a job of ``job_type`` is drained.

    Signature: handler(job_entry: JobQueueEntry, db: Session, cancel: Event) -> None
    The handler must set the target entity's status and leave the job terminal
    before returning: mark_complete, raise (failed or retried), or a cancel. An
    entry still 'running' after the handler returns is marked failed with
    ``HANDLER_RETURNED_WITHOUT_TERMINAL_STATE``. ``recover(db)`` runs at startup, after
    the jobs of the previous process were marked failed.
    """
    _handlers[job_type] = handler
    if recover:
        _recoveries[job_type] = recover


def enqueue(
    job_type: str,
    target_id: int,
    *,
    payload: dict | None = None,
    priority: int = 0,
    max_attempts: int = 1,
) -> JobQueueEntry:
    """Persist a job to the queue so it survives restarts."""
    db = _make_session()
    try:
        entry = JobQueueEntry(
            job_type=job_type,
            target_id=target_id,
            status="pending",
            priority=priority,
            payload_json=json.dumps(payload) if payload else None,
            max_attempts=max_attempts,
        )
        db.add(entry)
        db.commit()
        db.refresh(entry)
        return entry
    finally:
        db.close()


def list_jobs(
    *,
    skip: int = 0,
    limit: int = 50,
    status: str | None = None,
    job_type: str | None = None,
) -> list[dict]:
    """Return lightweight serializable job summaries."""
    db = _make_session()
    try:
        query = db.query(JobQueueEntry)
        if status is not None:
            query = query.filter(JobQueueEntry.status == status)
        if job_type is not None:
            query = query.filter(JobQueueEntry.job_type == job_type)
        entries = (
            query.order_by(JobQueueEntry.created_at.desc())
            .offset(skip)
            .limit(limit)
            .all()
        )
        return [_serialize(e) for e in entries]
    finally:
        db.close()


def get_job(job_id: int) -> dict | None:
    """Get a single job by ID."""
    db = _make_session()
    try:
        entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == job_id).first()
        return _serialize(entry) if entry else None
    finally:
        db.close()


def cancel_job(job_id: int) -> bool:
    """Mark a job cancelled in the DB and set its cancel event.

    Returns True if the job was found and cancellable, False otherwise. A running
    job's target row is settled by ``_execute_job`` once the handler has stopped.
    """
    db = _make_session()
    try:
        now = datetime.now(UTC)
        # Conditional updates: a job that finished or was claimed since the caller
        # looked must not be overwritten from a stale read.
        for was in ("pending", "running"):
            if (
                db.query(JobQueueEntry)
                .filter(JobQueueEntry.id == job_id, JobQueueEntry.status == was)
                .update({"status": "cancelled", "completed_at": now}, synchronize_session=False)
            ):
                break
        else:
            return False
        if was == "pending":
            entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == job_id).one()
            _terminalize_target(entry, "cancelled", None, now, db)
        db.commit()
    finally:
        db.close()

    event = _cancel_events.get(job_id)
    if event:
        event.set()
    return True


def executing_job_ids() -> set[int]:
    """Entries whose handler is still running in this process, cancelled or not."""
    with _RUNNING_LOCK:
        return set(_RUNNING_JOBS)


def _serialize(entry: JobQueueEntry) -> dict:
    payload = json.loads(entry.payload_json) if entry.payload_json else {}
    return {
        "id": entry.id,
        "job_type": entry.job_type,
        "target_id": entry.target_id,
        "status": entry.status,
        "priority": entry.priority,
        "error_msg": entry.error_msg,
        "attempt": entry.attempt,
        "max_attempts": entry.max_attempts,
        "created_at": entry.created_at.isoformat() if entry.created_at else None,
        "started_at": entry.started_at.isoformat() if entry.started_at else None,
        "completed_at": entry.completed_at.isoformat() if entry.completed_at else None,
        "remote_job_id": payload.get("remote_job_id"),
    }


def update_payload(job_id: int, **values: object) -> None:
    """Merge durable handler metadata into a job payload without adding schema columns."""
    db = _make_session()
    try:
        entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == job_id).first()
        if entry is None:
            return
        payload = json.loads(entry.payload_json) if entry.payload_json else {}
        payload.update(values)
        entry.payload_json = json.dumps(payload)
        db.commit()
    finally:
        db.close()


def _lock_path() -> Path:
    """Lockfile beside the SQLite DB so every process coordinates on the same file."""
    from backend.db.database import REPO_ROOT, engine

    db_file = engine.url.database
    if db_file and db_file != ":memory:":
        base = Path(db_file).resolve().parent
    else:
        base = REPO_ROOT / "data"
    base.mkdir(parents=True, exist_ok=True)
    return base / "jobq-worker.lock"


def _acquire_worker_lock() -> bool:
    """Take an exclusive OS lock so only one process drains the queue.

    The OS drops the lock when the holder exits or crashes, so there is no
    stale-lock handling.  Returns True on success, False if another process
    already holds it.
    """
    global _lock_fh
    if _lock_fh is not None:
        return True
    fh = open(_lock_path(), "a+")
    try:
        fh.seek(0)
        if sys.platform == "win32":
            import msvcrt

            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        return False
    _lock_fh = fh
    return True


def _release_worker_lock() -> None:
    global _lock_fh
    if _lock_fh is None:
        return
    try:
        _lock_fh.seek(0)
        if sys.platform == "win32":
            import msvcrt

            msvcrt.locking(_lock_fh.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(_lock_fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    finally:
        _lock_fh.close()
        _lock_fh = None


def start_worker() -> bool:
    """Launch the background drain loop and report whether this process owns it.

    Only the process that wins the OS drain lock runs a worker (and the
    startup reaper); others keep serving requests while the lock holder
    executes jobs.
    """
    # Single drain-worker via OS file lock — revisit if true
    # multi-worker job execution is ever needed
    global _worker
    if _worker is not None and _worker.is_alive():
        return True
    if not _acquire_worker_lock():
        logger.warning(
            "JobQueue: drain-worker lock held by another process; not starting a "
            "worker here (jobs run in the lock-holding process)."
        )
        return False
    from backend.services.colmap_process import end_leftover

    end_leftover()
    reaped = claim_stale_jobs()
    if reaped:
        logger.info("JobQueue: recovered %d orphaned running jobs on startup", reaped)
    _shutdown.clear()
    _worker = threading.Thread(target=_drain_loop, daemon=True, name="jobq-worker")
    _worker.start()
    return True


def shutdown_worker(timeout: float = 5.0) -> None:
    """Signal the worker to stop, wait for it, and release the drain lock."""
    _shutdown.set()
    if _worker is not None and _worker.is_alive():
        _worker.join(timeout=timeout)
    _stop_jobs_with_app(timeout)
    _release_worker_lock()


def _stop_jobs_with_app(timeout: float) -> None:
    """Set the cancel event of each job that runs COLMAP here and wait for its handler.

    The row stays 'running', which is how the handler tells this from a user's cancel.
    """
    running = executing_job_ids()
    if not running:
        return
    db = _make_session()
    try:
        ids = {i for i in running if _runs_colmap_here(i, db)}
    finally:
        db.close()
    for job_id in ids:
        if event := _cancel_events.get(job_id):
            event.set()
    deadline = time.monotonic() + timeout
    while ids & executing_job_ids() and time.monotonic() < deadline:
        time.sleep(0.05)


def _runs_colmap_here(job_id: int, db) -> bool:
    """A child process outlives the app. A remote run is meant to: it never has these statuses."""
    from backend.db.models import Reconstruction

    entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == job_id).first()
    if entry is None or entry.job_type != RECONSTRUCTION:
        return entry is not None and entry.job_type == TESLA_SCENE
    status = db.query(Reconstruction.status).filter(Reconstruction.id == entry.target_id).scalar()
    return status in (
        LiveReconstructionStatus.RUNNING_COLMAP, LiveReconstructionStatus.RUNNING_GSPLAT
    )


def claim_stale_jobs() -> int:
    """Recover jobs left 'running' by a previous process (startup, lock holder only).

    A local job is truly dead — its worker thread died with the process — so it
    is marked failed.  A reconstruction job whose target is ``running_remote`` is
    NOT dead: the remote worker keeps computing.  Such rows are reset to
    ``pending`` WITHOUT touching ``attempt`` so the drain loop re-dispatches and
    the existing ``remote_job_id`` short-circuit resumes polling instead of
    restarting the reconstruction.  Returns the number of rows acted on.
    """
    from backend.db.models import Reconstruction

    db = _make_session()
    try:
        now = datetime.now(UTC)
        acted = 0
        for entry in db.query(JobQueueEntry).filter(JobQueueEntry.status == "running").all():
            remote_alive = False
            if entry.job_type == RECONSTRUCTION:
                rec = (
                    db.query(Reconstruction)
                    .filter(Reconstruction.id == entry.target_id)
                    .first()
                )
                remote_alive = rec is not None and rec.status == "running_remote"
            if remote_alive:
                entry.status = "pending"
                entry.started_at = None
                entry.error_msg = None
            else:
                entry.status = "failed"
                error = ORPHANED_BY_RESTART
                entry.error_msg = error
                entry.completed_at = now
                _terminalize_target(entry, "failed", error, now, db)
            acted += 1
        db.flush()
        _fail_unqueued_targets(now, db)
        db.commit()
        for recover in _recoveries.values():
            recover(db)
        return acted
    finally:
        db.close()


def _fail_unqueued_targets(now: datetime, db) -> None:
    """Fail live target rows that no queued job will ever finish (startup only)."""
    from backend.db.models import Reconstruction, SessionComparison

    # Orthomosaic exports have their own pass, ``reset_dangling_ortho_status``.
    for job_type, column, live in (
        (RECONSTRUCTION, Reconstruction.status, LIVE_RECONSTRUCTION_STATUSES),
        (SESSION_COMPARISON, SessionComparison.status, LIVE_JOB_STATUSES),
        (MESH_EXPORT, Reconstruction.mesh_status, LIVE_JOB_STATUSES),
        (FLYTHROUGH_RENDER, Reconstruction.flythrough_status, LIVE_JOB_STATUSES),
        (SEMANTIC_LABELING, Reconstruction.semantic_status, LIVE_JOB_STATUSES),
    ):
        model = column.class_
        queued = db.query(JobQueueEntry.target_id).filter(
            JobQueueEntry.job_type == job_type,
            JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
        )
        for (target_id,) in db.query(model.id).filter(
            column.in_(live), model.id.not_in(queued)
        ):
            _terminalize_target(
                JobQueueEntry(job_type=job_type, target_id=target_id),
                "failed", "Server restart — no queued job is left to finish this", now, db,
            )


# Module-level session factory — tests can override to point at the test DB.
_make_session = SessionLocal


def _claim_pending(db, entry_id: int, now: datetime) -> bool:
    """Atomically move one pending row to running. True iff this caller won it."""
    rows = (
        db.query(JobQueueEntry)
        .filter(JobQueueEntry.id == entry_id, JobQueueEntry.status == "pending")
        .update(
            {
                "status": "running",
                "started_at": now,
                "attempt": JobQueueEntry.attempt + 1,
                "error_msg": None,
            },
            synchronize_session=False,
        )
    )
    db.commit()
    return rows == 1


def _drain_loop() -> None:
    """Single background thread that polls the queue and dispatches jobs.

    Enforces concurrency limits:
    - max 1 GPU-bound job (``GPU_JOB_TYPES``) at a time.
    - Comparison jobs are CPU-bound and can run alongside GPU work.
    """
    while not _shutdown.is_set():
        # Drain any pending job whose type's slot is free
        dispatched = False

        db = _make_session()
        try:
            # Check current concurrency
            with _RUNNING_LOCK:
                running_gpu = any(
                    _job_type_for_id(eid, db) in GPU_JOB_TYPES
                    for eid in _RUNNING_JOBS
                )

            # Pick the highest-priority, oldest pending job
            query = db.query(JobQueueEntry).filter(
                JobQueueEntry.status == "pending"
            ).order_by(
                JobQueueEntry.priority.desc(),
                JobQueueEntry.created_at.asc(),
            )

            for entry in query.all():
                is_gpu = entry.job_type in GPU_JOB_TYPES
                if is_gpu and running_gpu:
                    continue  # GPU slot occupied — skip for now

                if entry.job_type not in _handlers:
                    logger.warning("No handler registered for job_type=%s", entry.job_type)
                    _mark_failed(entry.id, f"No handler for {entry.job_type}", db=db)
                    continue

                # Atomic claim: flip pending→running in one conditional UPDATE so
                # two drainers can never both grab the same row (double dispatch).
                if not _claim_pending(db, entry.id, datetime.now(UTC)):
                    continue  # Lost the race — another claim won this row.
                db.refresh(entry)

                with _RUNNING_LOCK:
                    _RUNNING_JOBS.add(entry.id)
                if is_gpu:
                    running_gpu = True

                # Dispatch in a daemon thread so the drain loop picks up
                # the next job if a non-GPU slot is free.
                cancel = threading.Event()
                _cancel_events[entry.id] = cancel
                t = threading.Thread(
                    target=_execute_job,
                    args=(entry.id, entry.job_type, entry.target_id, entry.payload_json, cancel),
                    daemon=True,
                    name=f"jobq-{entry.id}",
                )
                t.start()
                dispatched = True
                break  # One per loop iteration; pick next on next pass

        except Exception:
            logger.exception("JobQueue drain loop error")
        finally:
            db.close()

        if not dispatched:
            _shutdown.wait(timeout=0.5)


def _job_type_for_id(entry_id: int, db) -> str | None:
    entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == entry_id).first()
    return entry.job_type if entry else None


def _execute_job(
    job_id: int,
    job_type: str,
    target_id: int,
    payload_json: str | None,
    cancel: threading.Event,
) -> None:
    handler = _handlers.get(job_type)
    if handler is None:
        _mark_failed(job_id, f"No handler for {job_type}")
        return

    db = _make_session()
    try:
        entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == job_id).first()
        if entry is None or entry.status == "cancelled":
            return
        handler(entry, db, cancel)
    except JobNonRetryableError as exc:
        # A handler may raise this after a failed flush; the session must be rolled
        # back before it can record anything.
        db.rollback()
        _mark_failed(job_id, str(exc)[:5000], db=db)
    except Exception as exc:
        logger.warning("Job %s failed", job_id, exc_info=True)
        # The handler's session may hold an aborted transaction — roll it back
        # and close it before rebinding, or SQLite keeps the write lock and the
        # retry hits "database is locked".
        try:
            db.rollback()
        finally:
            db.close()
        db = _make_session()
        try:
            entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == job_id).first()
            if entry is None:
                return
            if entry.attempt < entry.max_attempts:
                # Re-queue for retry. Use the same cancelled predicate _mark_failed
                # and mark_complete use so a cancel that races this write is never
                # overwritten — the row stays cancelled instead of being resurrected.
                db.query(JobQueueEntry).filter(
                    JobQueueEntry.id == job_id,
                    JobQueueEntry.status != "cancelled",
                ).update(
                    {"status": "pending", "error_msg": str(exc)[:5000]},
                    synchronize_session=False,
                )
                db.commit()
            else:
                _mark_failed(job_id, str(exc)[:5000], db=db)
        except Exception:
            logger.exception("Error handling job %s failure", job_id)
        finally:
            db.close()
    else:
        try:
            _fail_if_still_running(job_id, HANDLER_RETURNED_WITHOUT_TERMINAL_STATE, db)
        except Exception:
            logger.exception("Error checking job %s for a terminal state", job_id)
    finally:
        _cancel_events.pop(job_id, None)
        try:
            db.close()
        except Exception:
            logger.exception("Error closing the session of job %s", job_id)
        try:
            _settle_cancelled(job_id)
        except Exception:
            logger.exception("Error settling cancelled job %s", job_id)
        # Last: until here a retry must still see this job as executing.
        with _RUNNING_LOCK:
            _RUNNING_JOBS.discard(job_id)


def _settle_cancelled(job_id: int) -> None:
    """Make a cancelled entry and its target agree once the handler has stopped.

    Work that finished anyway wins: the entry becomes completed. Otherwise the
    target is terminalized.
    """
    db = _make_session()
    try:
        entry = db.query(JobQueueEntry).filter(
            JobQueueEntry.id == job_id, JobQueueEntry.status == "cancelled"
        ).first()
        if entry is None:
            return
        if _target_completed(entry, db):
            entry.status = "completed"
        else:
            _terminalize_target(entry, "cancelled", None, datetime.now(UTC), db)
        db.commit()
    finally:
        db.close()


def _target_completed(entry, db) -> bool:
    from backend.db.models import Reconstruction, SessionComparison

    column = {
        RECONSTRUCTION: Reconstruction.status,
        SESSION_COMPARISON: SessionComparison.status,
        **{
            job_type: getattr(Reconstruction, f"{prefix}_status")
            for job_type, prefix in _OUTPUT_COLUMN_PREFIXES.items()
        },
    }.get(entry.job_type)
    if column is None:
        return False
    return (
        db.query(column).filter(column.class_.id == entry.target_id).scalar() == "complete"
    )


def _mark_failed(job_id: int, error: str, *, db=None) -> None:
    own_db = db is None
    if own_db:
        db = _make_session()
    try:
        entry = db.query(JobQueueEntry).filter(
            JobQueueEntry.id == job_id, JobQueueEntry.status != "cancelled"
        ).first()
        if entry is None:
            return
        now = datetime.now(UTC)
        entry.status = "failed"
        entry.error_msg = error
        entry.completed_at = now
        _terminalize_target(entry, "failed", error, now, db)
        db.commit()
    finally:
        if own_db:
            db.close()


def _fail_if_still_running(job_id: int, error: str, db) -> None:
    """Fail an entry whose handler returned without completing, failing or cancelling it.

    Without this the row reads 'running' — a phantom job in the Jobs tab, and for a
    reconstruction a row stuck in a live status — until the next restart's reaper.
    The conditional UPDATE leaves an entry the handler already finished untouched.
    """
    db.rollback()  # drop anything the handler left uncommitted before writing
    now = datetime.now(UTC)
    updated = (
        db.query(JobQueueEntry)
        .filter(JobQueueEntry.id == job_id, JobQueueEntry.status == "running")
        .update(
            {"status": "failed", "error_msg": error, "completed_at": now},
            synchronize_session=False,
        )
    )
    if updated:
        logger.warning("JobQueue: job %s handler returned while still running", job_id)
        entry = db.query(JobQueueEntry).filter(JobQueueEntry.id == job_id).one()
        _terminalize_target(entry, "failed", error, now, db)
    db.commit()


def _terminalize_target(entry, status: str, error: str | None, now: datetime, db) -> None:
    """Finish a live target row when its queue entry reaches a terminal state."""
    from backend.db.models import Reconstruction, SessionComparison

    if entry.job_type == RECONSTRUCTION:
        db.query(Reconstruction).filter(
            Reconstruction.id == entry.target_id,
            Reconstruction.status.in_(LIVE_RECONSTRUCTION_STATUSES),
        ).update(
            {"status": status, "step": status, "error_msg": error, "completed_at": now},
            synchronize_session=False,
        )
    elif entry.job_type == SESSION_COMPARISON:
        # Comparisons have no 'cancelled' status.
        db.query(SessionComparison).filter(
            SessionComparison.id == entry.target_id,
            SessionComparison.status.in_(LIVE_JOB_STATUSES),
        ).update(
            {"status": "failed", "error_msg": error or "Cancelled by user", "completed_at": now},
            synchronize_session=False,
        )
    elif prefix := _OUTPUT_COLUMN_PREFIXES.get(entry.job_type):
        if entry.job_type != FLYTHROUGH_RENDER and status == "cancelled":
            # Only flythroughs have a 'cancelled' status.
            status, error = "failed", "Cancelled by user"
        db.query(Reconstruction).filter(
            Reconstruction.id == entry.target_id,
            getattr(Reconstruction, f"{prefix}_status").in_(LIVE_JOB_STATUSES),
        ).update(
            {f"{prefix}_status": status, f"{prefix}_error": error},
            synchronize_session=False,
        )


def mark_complete(job_id: int) -> None:
    """Mark a job as successfully completed."""
    db = _make_session()
    try:
        db.query(JobQueueEntry).filter(
            JobQueueEntry.id == job_id, JobQueueEntry.status != "cancelled"
        ).update({
            "status": "completed",
            "completed_at": datetime.now(UTC),
        })
        db.commit()
    finally:
        db.close()
