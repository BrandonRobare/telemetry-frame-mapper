"""Dispatching and polling a shared-storage remote worker."""

from __future__ import annotations

import json
import logging
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy.orm import Session as DBSession

from backend.db.models import Image
from backend.services.job_queue import JobNonRetryableError, update_payload
from backend.services.reconstruction.diagnostics import _store_reprojection_errors
from backend.services.reconstruction.georef import _compute_geo_transform
from backend.services.reconstruction.paths import _splat_output_path
from backend.services.reconstruction.splat_artifacts import _shared_splat_artifacts
from backend.services.reconstruction.state import _ERROR_MSG_MAX_CHARS, _log_rec, _update_rec
from backend.services.remote_worker import (
    RemoteWorkerError,
    dispatch_reconstruction,
    get_reconstruction_status,
)
from backend.services.remote_worker import (
    cancel_reconstruction as cancel_remote_reconstruction,
)

logger = logging.getLogger(__name__)

# Remote poll liveness: a single dropped poll (connection reset, read timeout)
# must not orphan an hours-long remote job.  Declare the remote dead only after
# BOTH thresholds are crossed; reset on any successful poll.
_REMOTE_POLL_MAX_CONSECUTIVE_FAILURES = 5
_REMOTE_POLL_FAILURE_WINDOW_S = 600  # 10 minutes since the last successful poll


def _cancel_remote_best_effort(config: dict, remote_job_id, reconstruction_id: int) -> None:
    """Best-effort remote cancel so a terminal local transition never orphans a remote job."""
    if not (isinstance(remote_job_id, str) and remote_job_id):
        return
    try:
        cancel_remote_reconstruction(config, remote_job_id)
    except RemoteWorkerError:
        logger.warning("Remote cancel for job %s failed", remote_job_id)
        _log_rec(reconstruction_id, "Remote worker cancellation request failed")


def _run_remote_pipeline(
    entry, db: DBSession, cancel: threading.Event, payload: dict, config: dict
) -> None:
    """Dispatch once and poll a configured shared-storage worker through the existing queue."""
    reconstruction_id = entry.target_id
    remote_job_id = payload.get("remote_job_id")
    consecutive_failures = 0
    last_success = time.monotonic()
    try:
        if not isinstance(remote_job_id, str) or not remote_job_id:
            remote_job_id = dispatch_reconstruction(config, payload, reconstruction_id, entry.id)
            update_payload(entry.id, remote_job_id=remote_job_id)
            _log_rec(reconstruction_id, f"Remote worker accepted job {remote_job_id}")

        while not cancel.is_set():
            try:
                status = get_reconstruction_status(config, remote_job_id)
            except RemoteWorkerError as exc:
                consecutive_failures += 1
                elapsed = time.monotonic() - last_success
                logger.warning(
                    "Remote poll for reconstruction %s failed (attempt %d/%d): %s",
                    reconstruction_id,
                    consecutive_failures,
                    _REMOTE_POLL_MAX_CONSECUTIVE_FAILURES,
                    exc,
                )
                _log_rec(
                    reconstruction_id,
                    f"Remote poll failed (attempt {consecutive_failures}): {exc}",
                )
                if (
                    consecutive_failures >= _REMOTE_POLL_MAX_CONSECUTIVE_FAILURES
                    and elapsed >= _REMOTE_POLL_FAILURE_WINDOW_S
                ):
                    raise RemoteWorkerError(
                        f"Remote worker unreachable for {int(elapsed)}s after "
                        f"{consecutive_failures} consecutive poll failures: {exc}"
                    ) from exc
                cancel.wait(config["poll_interval_seconds"])
                continue
            consecutive_failures = 0
            last_success = time.monotonic()
            state = status.get("status")
            if state in {"queued", "running"}:
                _update_rec(
                    db,
                    reconstruction_id,
                    status="running_remote",
                    step=str(status.get("step", "remote worker"))[:200],
                    progress_pct=float(status.get("progress_pct", 0.0)),
                    # The worker has a queue of its own.
                    **({"started_at": None} if state == "queued" else {}),
                )
                cancel.wait(config["poll_interval_seconds"])
                continue
            if state == "complete":
                result = status.get("result", {})
                result = result if isinstance(result, dict) else {}
                artifacts = _shared_splat_artifacts(reconstruction_id)
                if artifacts is None:
                    message = (
                        "Remote worker reported complete but no splat was found at "
                        f"{_splat_output_path(reconstruction_id)}; the worker must write "
                        "its artifacts to the shared exports directory"
                    )
                    _update_rec(
                        db,
                        reconstruction_id,
                        status="failed",
                        step="failed",
                        error_msg=message,
                        completed_at=datetime.now(UTC),
                    )
                    raise JobNonRetryableError(message)
                # Worker and API share storage, so the sparse model lands locally
                # at colmap_dir. Run the same in-process solve; leave the transform
                # NULL (never a placeholder) if no local sparse model is present.
                geo = None
                colmap_dir = payload.get("colmap_dir")
                if colmap_dir:
                    images = db.query(Image).filter(
                        Image.id.in_(payload.get("image_ids", []))
                    ).all()
                    geo = _compute_geo_transform(reconstruction_id, Path(colmap_dir), images)
                    try:
                        _store_reprojection_errors(db, reconstruction_id, Path(colmap_dir))
                    except Exception:  # a file the worker wrote badly must not fail its run
                        db.rollback()
                        logger.warning("Could not read the worker's COLMAP model", exc_info=True)
                _update_rec(
                    db,
                    reconstruction_id,
                    status="complete",
                    step="done",
                    progress_pct=100.0,
                    **artifacts,
                    frames_registered=result.get("frames_registered"),
                    gaussian_count=result.get("gaussian_count"),
                    psnr=result.get("psnr"),
                    ssim=result.get("ssim"),
                    geo_transform=json.dumps(geo) if geo else None,
                    completed_at=datetime.now(UTC),
                )
                _log_rec(reconstruction_id, "Remote worker: complete")
                return
            if state == "cancelled":
                message = str(status.get("error", "Remote worker cancelled"))[
                    :_ERROR_MSG_MAX_CHARS
                ]
                _update_rec(
                    db,
                    reconstruction_id,
                    status="cancelled",
                    step="cancelled",
                    error_msg=message,
                    completed_at=datetime.now(UTC),
                )
                entry.status = "cancelled"
                entry.completed_at = datetime.now(UTC)
                db.commit()
                return
            if state == "failed":
                message = str(status.get("error", f"Remote worker {state}"))[:_ERROR_MSG_MAX_CHARS]
                _update_rec(
                    db,
                    reconstruction_id,
                    status=state,
                    step=state,
                    error_msg=message,
                    completed_at=datetime.now(UTC),
                )
                raise JobNonRetryableError(message)
            raise RemoteWorkerError("Remote worker returned an unknown job status")
    except RemoteWorkerError as exc:
        _update_rec(
            db,
            reconstruction_id,
            status="failed",
            step="remote worker error",
            error_msg=str(exc)[:_ERROR_MSG_MAX_CHARS],
            completed_at=datetime.now(UTC),
        )
        _cancel_remote_best_effort(config, remote_job_id, reconstruction_id)
        raise JobNonRetryableError(str(exc)) from exc
    if cancel.is_set():
        _cancel_remote_best_effort(config, remote_job_id, reconstruction_id)
        _update_rec(
            db,
            reconstruction_id,
            status="cancelled",
            step="cancelled",
            error_msg="Cancelled by user",
            completed_at=datetime.now(UTC),
        )
