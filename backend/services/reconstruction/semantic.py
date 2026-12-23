"""Per-Gaussian semantic labels: computation, job and viewer overlay."""

from __future__ import annotations

import threading
from pathlib import Path

from sqlalchemy import or_
from sqlalchemy.orm import Session as DBSession

from backend.core.config import get_reconstruction_config, get_render_config
from backend.db.models import JobQueueEntry, Reconstruction
from backend.services import accelerator, ply_io, splat_trainer
from backend.services.colmap_io import _pick_best_submodel
from backend.services.errors import AlreadyRunningError, NotFoundError
from backend.services.job_queue import (
    LIVE_JOB_STATUSES,
    SEMANTIC_LABELING,
    enqueue,
    executing_job_ids,
    mark_complete,
)
from backend.services.reconstruction.paths import _reconstruction_export_dir
from backend.services.reconstruction.pointcloud import _semantic_sidecar_for_splat
from backend.services.reconstruction.state import _ERROR_MSG_MAX_CHARS, _log_rec
from backend.services.semantic_labels import (
    NUM_CLASSES,
    accumulate_votes,
    finalize_labels,
    is_sidecar_stale,
    lod_labels,
    project_to_view,
    read_sidecar,
    visibility_mask,
    write_sidecar,
)
from backend.services.semantic_segmenter import segment_frame
from backend.services.splat_backends import (
    ReconstructionCancelled,
    TrainerConfig,
    get_renderer_backend,
)


def render_expected_depth(
    cloud: ply_io.GaussianCloud, view: dict, *, device: str | None = None
):
    """Render expected depth for one COLMAP view through the selected rasterizer."""
    import torch

    renderer = get_renderer_backend()
    if not renderer.is_available():
        raise RuntimeError("Expected-depth rendering requires a compatible CUDA splat backend")
    resolved_device = (
        device if device is not None else accelerator.device_str(torch, allow_metal=False)
    )
    depth = renderer.rasterize(
        torch,
        cloud,
        view["viewmat"],
        int(view["width"]),
        int(view["height"]),
        resolved_device,
        sh_degree=0,
        intrinsics=view["intrinsics"],
        render_mode="ED",
        packed=True,
    )
    return depth.detach().cpu().numpy()


def _training_downscale_factor(preset: str | None) -> int:
    """Downscale factor the reconstruction's preset trained at (>= 1).

    Semantic labelling reuses the training views, so it must reuse the training
    resolution too: a 400-frame 4000x3000 survey is ~14 GB of uint8 at full
    resolution and ~0.9 GB at the full preset's downscale of 2 (#634).
    """
    presets = get_reconstruction_config().get("presets", {})
    preset_cfg = presets.get(preset or "") or presets.get("quick") or {}
    return max(1, int(TrainerConfig.from_preset(preset_cfg).downscale_factor))


def compute_semantic_labels(
    rec: Reconstruction,
    *,
    log_cb=None,
    cancel: threading.Event | None = None,
) -> Path:
    """Compute per-gaussian semantic labels and write semantic_labels.npz."""
    import numpy as np

    from backend.services import colmap_io

    if not rec.colmap_dir:
        raise RuntimeError("COLMAP workspace not found")
    if not rec.splat_path or not Path(rec.splat_path).exists():
        raise RuntimeError("Splat file not found on disk")
    cancel = cancel or threading.Event()
    splat_path = Path(rec.splat_path)
    colmap_dir = Path(rec.colmap_dir)
    cloud = ply_io.read_3dgs_ply(splat_path)
    model = colmap_io.read_model(_pick_best_submodel(colmap_dir / "sparse"))
    downscale = _training_downscale_factor(rec.preset)
    views = splat_trainer._load_dataset(__import__("torch"), colmap_dir, model, downscale)
    votes = np.zeros((len(cloud.means), NUM_CLASSES), dtype=np.float32)
    with splat_trainer._GPU_LOCK:
        segmenter = None
        for index, view in enumerate(views, start=1):
            if cancel.is_set():
                raise ReconstructionCancelled("semantic labeling cancelled")
            labels_2d, _confidence = segment_frame(view["pixels"].numpy(), segmenter=segmenter)
            expected_depth = render_expected_depth(cloud, view)
            projected = project_to_view(cloud.means, view["viewmat"], view["intrinsics"])
            visible = visibility_mask(projected, expected_depth)
            accumulate_votes(votes, labels_2d, projected, visible, cloud.opacities)
            if log_cb:
                log_cb(f"Semantic labels: processed view {index}/{len(views)}")
    labels, confidence = finalize_labels(votes)
    render_cfg = get_render_config()
    labels_medium = lod_labels(
        labels,
        cloud.opacities,
        float(render_cfg.get("lod_medium_ratio", 0.5)),
    )
    labels_preview = lod_labels(
        labels,
        cloud.opacities,
        float(render_cfg.get("lod_preview_ratio", 0.1)),
    )
    out_path = write_sidecar(
        _reconstruction_export_dir(rec.id),
        labels,
        confidence,
        labels_medium,
        labels_preview,
        extra_meta={"source": "semantic_labeling"},
    )
    return out_path


def start_semantic_labeling(reconstruction_id: int, db: DBSession) -> Reconstruction:
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if rec is None:
        raise NotFoundError("Reconstruction not found")
    if rec.status != "complete":
        raise ValueError("Reconstruction must be complete before semantic labeling")
    if not rec.splat_path:
        raise NotFoundError("Splat file not found on disk")
    # A status left behind by a process that died has no live queue entry — clear
    # it rather than wedging the reconstruction as permanently "running".
    if rec.semantic_status in LIVE_JOB_STATUSES and not _has_live_semantic_job(
        db, reconstruction_id
    ):
        rec.semantic_status = None
        db.commit()
    if rec.semantic_status in LIVE_JOB_STATUSES:
        raise AlreadyRunningError(
            f"Semantic labeling already running for reconstruction {reconstruction_id}"
        )
    rec.semantic_status = "pending"
    rec.semantic_error = None
    db.commit()
    db.refresh(rec)

    enqueue(SEMANTIC_LABELING, reconstruction_id, priority=3)
    return rec


def _has_live_semantic_job(db: DBSession, reconstruction_id: int) -> bool:
    return (
        db.query(JobQueueEntry)
        .filter(
            JobQueueEntry.job_type == SEMANTIC_LABELING,
            JobQueueEntry.target_id == reconstruction_id,
            # A cancelled run still owns the row until its handler stops.
            or_(
                JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
                JobQueueEntry.id.in_(executing_job_ids()),
            ),
        )
        .first()
        is not None
    )


def _run_semantic_job(entry, db, cancel: threading.Event) -> None:
    """Job queue handler for semantic labelling."""
    reconstruction_id = entry.target_id
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if rec is None:
        return
    rec.semantic_status = "running"
    rec.semantic_error = None
    db.commit()

    try:
        path = compute_semantic_labels(
            rec,
            log_cb=lambda msg: _log_rec(reconstruction_id, msg),
            cancel=cancel,
        )
        rec.semantic_labels_path = str(path)
        rec.semantic_status = "complete"
        rec.semantic_error = None
        if rec.pointcloud_path:
            cached = Path(rec.pointcloud_path)
            if cached.exists():
                cached.unlink()
            rec.pointcloud_path = None
        db.commit()
        mark_complete(entry.id)
    except Exception as exc:
        db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).update({
            "semantic_status": "failed",
            "semantic_error": str(exc)[:_ERROR_MSG_MAX_CHARS],
        })
        db.commit()
        raise


def semantic_overlay_bytes(rec: Reconstruction, lod: str = "preview") -> bytes:
    import struct

    import numpy as np

    if not rec.splat_path:
        raise NotFoundError("Splat file not found on disk")
    labels_path = (
        Path(rec.semantic_labels_path)
        if rec.semantic_labels_path
        else _semantic_sidecar_for_splat(Path(rec.splat_path))
    )
    if not labels_path.exists():
        raise NotFoundError("Semantic labels not found")
    cloud = ply_io.read_3dgs_ply(Path(rec.splat_path))
    # Stale sidecar (older schema / count mismatch) → treat as absent (#498).
    if is_sidecar_stale(labels_path, len(cloud.means)):
        raise NotFoundError("Semantic labels not found")
    data = read_sidecar(labels_path)
    render_cfg = get_render_config()
    if lod == "preview":
        order = ply_io.prune_order(cloud.opacities, float(render_cfg.get("lod_preview_ratio", 0.1)))
        labels = data["labels_preview"]
    elif lod == "medium":
        order = ply_io.prune_order(cloud.opacities, float(render_cfg.get("lod_medium_ratio", 0.5)))
        labels = data["labels_medium"]
    else:
        order = np.arange(len(cloud.means))
        labels = data["labels"]
    xyz = np.asarray(cloud.means[order], dtype="<f4")
    labels = np.asarray(labels, dtype=np.uint8)
    return struct.pack("<I", len(labels)) + xyz.tobytes() + labels.tobytes()
