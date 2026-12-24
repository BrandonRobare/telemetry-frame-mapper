"""Whether a failed or cancelled run can be started again with exactly the same photos."""

from __future__ import annotations

from pathlib import Path

from sqlalchemy.orm import Session as DBSession

from backend.core.config import default_reconstruction_config
from backend.db.models import Image, Reconstruction, ReconstructionFrame
from backend.services.job_queue import LIVE_RECONSTRUCTION_STATUSES

_RESTARTABLE = {"failed", "cancelled"}


def plan_restart(db: DBSession, rec: Reconstruction) -> dict:
    """What starting *rec* again would use, or why it must not. Never writes anything.

    ``conflict`` marks a refusal that is about the runs' state, not about the run itself.
    """
    images = (
        db.query(Image)
        .join(ReconstructionFrame, ReconstructionFrame.image_id == Image.id)
        .filter(ReconstructionFrame.reconstruction_id == rec.id)
        .all()
    )
    reason, conflict = _refusal(db, rec, images)
    return {
        "allowed": reason is None,
        "reason": reason,
        "preset": rec.preset,
        "photo_count": len(images),
        "image_ids": [image.id for image in images],
        "conflict": conflict,
    }


def _refusal(db: DBSession, rec: Reconstruction, images: list) -> tuple[str | None, bool]:
    if rec.status not in _RESTARTABLE:
        return "Only a failed or cancelled run can be started again.", True
    live = db.query(Reconstruction.id).filter(
        Reconstruction.session_id == rec.session_id,
        Reconstruction.status.in_(LIVE_RECONSTRUCTION_STATUSES),
    ).first()
    if live:
        return (
            f"Run #{live.id} is already in progress for this session. "
            "Wait for it to finish or cancel it first."
        ), True
    recorded = rec.frames_used or 0
    if recorded == 0:
        return "This run did not record which photos it used. Start one from Reconstruct.", False
    if (deleted := recorded - len(images)) > 0:
        return (
            f"{deleted} of its {recorded} photos {'was' if deleted == 1 else 'were'} deleted. "
            "Start a new run from Reconstruct."
        ), False
    if unusable := sum(not image.usable for image in images):
        return (
            f"{unusable} of its photos {'is' if unusable == 1 else 'are'} no longer marked "
            "usable. Mark them usable again, or start a new run from Reconstruct."
        ), False
    if missing := sum(not Path(image.filepath).is_file() for image in images):
        return (
            f"{missing} of its {recorded} photos cannot be found on disk. "
            "Reconnect the drive or card they were imported from, or import them again."
        ), False
    if rec.preset not in default_reconstruction_config()["presets"]:
        return f"The preset '{rec.preset}' no longer exists. Pick one in Reconstruct.", False
    # Both the pipeline's own message and a remote worker's raw one.
    if "out of memory" in (rec.error_msg or "").lower():
        return (
            "It ran out of GPU memory, and the same settings would fail again. "
            "In Reconstruct, choose the quick preset or use fewer photos."
        ), False
    return None, False
