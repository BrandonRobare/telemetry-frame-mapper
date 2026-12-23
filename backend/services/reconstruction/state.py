"""Log buffer, status versions and row updates shared by every reconstruction job."""

from __future__ import annotations

import threading
from datetime import UTC, datetime

from sqlalchemy.orm import Session as DBSession

from backend.db.models import Reconstruction

_rec_logs: dict[int, list[str]] = {}
_rec_logs_lock = threading.Lock()
_rec_status_lock = threading.Lock()
_rec_status_versions: dict[int, int] = {}
# Cap stored error messages to avoid bloating a DB row or JSON API response
# with a pathological multi-MB stderr dump, while still keeping enough of the
# tail to be actionable (the full log remains available via the
# /reconstruction/{id}/log endpoint).
_ERROR_MSG_MAX_CHARS = 5000


def _log_rec(rec_id: int, msg: str) -> None:
    with _rec_logs_lock:
        buf = _rec_logs.setdefault(rec_id, [])
        buf.append(f"{datetime.now(UTC).strftime('%H:%M:%S')} {msg}")
        if len(buf) > 500:
            _rec_logs[rec_id] = buf[-500:]


def get_rec_log(rec_id: int) -> list[str]:
    with _rec_logs_lock:
        return list(_rec_logs.get(rec_id, []))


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
    if "completed_at" in kwargs and "duration_s" not in kwargs:
        started_at = (
            db.query(Reconstruction.started_at)
            .filter(Reconstruction.id == rec_id)
            .scalar()
        )
        kwargs["duration_s"] = _duration_seconds(started_at, kwargs["completed_at"])
    db.query(Reconstruction).filter(Reconstruction.id == rec_id).update(kwargs)
    db.commit()
    notify_reconstruction_status_changed(rec_id)


def _duration_seconds(started_at: datetime | None, completed_at: datetime | None) -> float | None:
    if started_at is None or completed_at is None:
        return None
    if started_at.tzinfo is not None and completed_at.tzinfo is None:
        completed_at = completed_at.replace(tzinfo=UTC)
    elif started_at.tzinfo is None and completed_at.tzinfo is not None:
        started_at = started_at.replace(tzinfo=UTC)
    return max(0.0, (completed_at - started_at).total_seconds())
