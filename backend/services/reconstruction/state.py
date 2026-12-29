"""Log buffer, status versions and row updates shared by every reconstruction job."""

from __future__ import annotations

import logging
import threading
from datetime import UTC, datetime

from sqlalchemy import func
from sqlalchemy.orm import Session as DBSession

from backend.core.config import get_config
from backend.db.models import Reconstruction
from backend.services.reconstruction.paths import rec_log_path

logger = logging.getLogger(__name__)

_rec_logs: dict[int, list[str]] = {}
_rec_logs_lock = threading.Lock()
_rec_status_lock = threading.Lock()
_rec_status_versions: dict[int, int] = {}
# Cap stored error messages to avoid bloating a DB row or JSON API response
# with a pathological multi-MB stderr dump, while still keeping enough of the
# tail to be actionable (the full log remains available via the
# /reconstruction/{id}/log endpoint).
_ERROR_MSG_MAX_CHARS = 5000
# A saved log past this is cut back to its newest half.
_LOG_FILE_MAX_BYTES = 1_000_000


def _log_rec(rec_id: int, msg: str) -> None:
    with _rec_logs_lock:
        buf = _rec_logs.setdefault(rec_id, [])
        line = f"{datetime.now(UTC).strftime('%H:%M:%S')} {msg}"
        buf.append(line)
        if len(buf) > 500:
            _rec_logs[rec_id] = buf[-500:]
        _save_log_line(rec_id, line)


def _save_log_line(rec_id: int, line: str) -> None:
    """Append to the run's log file. The log is a diagnostic: it must never fail a run."""
    try:
        path = rec_log_path(rec_id, get_config())
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("ab") as fh:
            fh.write(f"{line}\n".encode(errors="replace"))
            size = fh.tell()
        if size > _LOG_FILE_MAX_BYTES:
            tail = path.read_bytes()[-(_LOG_FILE_MAX_BYTES // 2):]
            trimmed = path.with_suffix(".tmp")
            trimmed.write_bytes(tail[tail.find(b"\n") + 1:])
            trimmed.replace(path)
    except Exception:
        logger.warning("Could not save the log of reconstruction %s", rec_id, exc_info=True)


def get_rec_log(rec_id: int) -> list[str]:
    """This process's lines, else the saved file's (after a restart)."""
    with _rec_logs_lock:
        if lines := _rec_logs.get(rec_id):
            return list(lines)
        try:
            saved = rec_log_path(rec_id, get_config()).read_bytes()
        except OSError:
            return []
    return saved.decode(errors="replace").splitlines()[-500:]


def discard_rec_log(rec_id: int) -> None:
    """Forget any log under this id: SQLite can hand a deleted run's id to a new one."""
    with _rec_logs_lock:
        _rec_logs.pop(rec_id, None)
        try:
            rec_log_path(rec_id, get_config()).unlink(missing_ok=True)
        except OSError:
            logger.warning("Could not remove the old log of reconstruction %s", rec_id)


def clear_rec_logs() -> None:
    with _rec_logs_lock:
        _rec_logs.clear()


def notify_reconstruction_status_changed(rec_id: int) -> None:
    with _rec_status_lock:
        _rec_status_versions[rec_id] = _rec_status_versions.get(rec_id, 0) + 1


def current_reconstruction_status_version(rec_id: int) -> int:
    with _rec_status_lock:
        return _rec_status_versions.get(rec_id, 0)


def _update_rec(db: DBSession, rec_id: int, **kwargs) -> None:
    if str(kwargs.get("status")).startswith("running_") and "started_at" not in kwargs:
        # The first running status starts the clock; the time in the queue does not count.
        kwargs["started_at"] = func.coalesce(Reconstruction.started_at, datetime.now(UTC))
    if "completed_at" in kwargs and "duration_s" not in kwargs:
        started_at = (
            db.query(Reconstruction.started_at)
            .filter(Reconstruction.id == rec_id)
            .scalar()
        )
        kwargs["duration_s"] = _duration_seconds(started_at, kwargs["completed_at"])
    db.query(Reconstruction).filter(Reconstruction.id == rec_id).update(kwargs)
    db.commit()
    if kwargs.get("status") == "failed":
        _log_rec(rec_id, f"Failed: {kwargs.get('error_msg')}")
    notify_reconstruction_status_changed(rec_id)


def _duration_seconds(started_at: datetime | None, completed_at: datetime | None) -> float | None:
    if started_at is None or completed_at is None:
        return None
    if started_at.tzinfo is not None and completed_at.tzinfo is None:
        completed_at = completed_at.replace(tzinfo=UTC)
    elif started_at.tzinfo is None and completed_at.tzinfo is not None:
        started_at = started_at.replace(tzinfo=UTC)
    return max(0.0, (completed_at - started_at).total_seconds())
