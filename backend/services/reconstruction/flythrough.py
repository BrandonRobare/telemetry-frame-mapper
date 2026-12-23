"""Server-side flythrough video render and its job."""

from __future__ import annotations

import json
import threading
from pathlib import Path

from sqlalchemy.orm import Session as DBSession

from backend.db.models import Reconstruction
from backend.services import splat_trainer
from backend.services.errors import AlreadyRunningError, NotFoundError
from backend.services.job_queue import FLYTHROUGH_RENDER, LIVE_JOB_STATUSES, enqueue, mark_complete
from backend.services.reconstruction.paths import _reconstruction_export_dir
from backend.services.reconstruction.state import _ERROR_MSG_MAX_CHARS
from backend.services.splat_backends import ReconstructionCancelled


def _validate_keyframes(keyframes: list[dict]) -> list[dict]:
    if len(keyframes) < 2:
        raise RuntimeError("At least two keyframes are required")
    normalized = []
    for index, frame in enumerate(keyframes):
        position = frame.get("position")
        target = frame.get("target", [0.0, 0.0, 0.0])
        duration_s = float(frame.get("duration_s", 3.0))
        if not isinstance(position, list) or len(position) != 3:
            raise RuntimeError(f"Keyframe {index} position must contain three numbers")
        if not isinstance(target, list) or len(target) != 3:
            raise RuntimeError(f"Keyframe {index} target must contain three numbers")
        if duration_s <= 0:
            raise RuntimeError(f"Keyframe {index} duration_s must be positive")
        normalized.append({
            "position": [float(v) for v in position],
            "target": [float(v) for v in target],
            "duration_s": duration_s,
        })
    return normalized


def _run_video_renderer(
    splat_path: Path,
    output_path: Path,
    keyframes: list[dict],
    *,
    fps: int = 30,
    width: int = 1920,
    height: int = 1080,
    cancel: threading.Event | None = None,
) -> Path:
    """Render an offline flythrough video when browser recording is unavailable."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    splat_trainer.render_flythrough(
        splat_path, output_path, keyframes,
        fps=fps, width=width, height=height, cancel=cancel,
    )
    if not output_path.exists():
        raise RuntimeError("Video renderer did not write an output file")
    return output_path


def start_flythrough_render(
    reconstruction_id: int,
    db: DBSession,
    keyframes: list[dict],
    *,
    fps: int = 30,
    width: int = 1920,
    height: int = 1080,
) -> Reconstruction:
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if rec is None:
        raise NotFoundError("Reconstruction not found")
    if rec.status != "complete":
        raise ValueError("Reconstruction must be complete before video render")
    if rec.flythrough_status in LIVE_JOB_STATUSES:
        raise AlreadyRunningError(
            f"Flythrough render already running for reconstruction {reconstruction_id}"
        )

    normalized_keyframes = _validate_keyframes(keyframes)

    rec.flythrough_status = "pending"
    rec.flythrough_error = None
    db.commit()
    db.refresh(rec)

    enqueue(
        FLYTHROUGH_RENDER,
        reconstruction_id,
        payload={
            "keyframes": normalized_keyframes,
            "fps": fps,
            "width": width,
            "height": height,
        },
        priority=3,
    )
    return rec


def _run_flythrough_job(entry, db, cancel: threading.Event) -> None:
    """Job queue handler for flythrough render."""
    reconstruction_id = entry.target_id
    payload = entry.payload_json
    kw: dict = json.loads(payload) if payload else {}
    keyframes = kw.get("keyframes", [])
    fps = kw.get("fps", 30)
    width = kw.get("width", 1920)
    height = kw.get("height", 1080)

    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if rec is None:
        return
    rec.flythrough_status = "running"
    rec.flythrough_error = None
    db.commit()

    try:
        if not rec.splat_path or not Path(rec.splat_path).exists():
            raise RuntimeError("Splat file not found on disk")
        output_path = _reconstruction_export_dir(rec.id) / "flythrough.mp4"
        rendered = _run_video_renderer(
            Path(rec.splat_path),
            output_path,
            keyframes,
            fps=fps,
            width=width,
            height=height,
            cancel=cancel,
        )
        rec.flythrough_path = str(rendered)
        rec.flythrough_status = "complete"
        rec.flythrough_error = None
        db.commit()
        mark_complete(entry.id)
    except ReconstructionCancelled:
        # Must precede the Exception branch (it is a RuntimeError subclass):
        # a cancelled render is not a failed one, and there is no error to show.
        db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).update({
            "flythrough_status": "cancelled",
            "flythrough_error": None,
        })
        db.commit()
    except Exception as exc:
        db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).update({
            "flythrough_status": "failed",
            "flythrough_error": str(exc)[:_ERROR_MSG_MAX_CHARS],
        })
        db.commit()
        raise
