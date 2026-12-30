"""Starting, cancelling and locally running a reconstruction."""

from __future__ import annotations

import json
import threading
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

from shapely.geometry import Point, shape
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session as DBSession

from backend.core.config import (
    get_config,
    get_reconstruction_config,
    get_remote_worker_config,
    resolve_reconstruction_preset,
)
from backend.db.database import SessionLocal
from backend.db.models import (
    Image,
    JobQueueEntry,
    Reconstruction,
    ReconstructionFrame,
    SessionFrameSelection,
)
from backend.services import accelerator, colmap_process
from backend.services.camera_calibration import calibration_profile_for_images
from backend.services.colmap_io import SUPPORTED_CAMERA_MODEL_NAMES
from backend.services.errors import AlreadyRunningError
from backend.services.job_queue import (
    LIVE_JOB_STATUSES,
    LIVE_RECONSTRUCTION_STATUSES,
    ORPHANED_BY_RESTART,
    RECONSTRUCTION,
    JobNonRetryableError,
    enqueue,
    mark_complete,
)
from backend.services.reconstruction.colmap import (
    _run_colmap,
    _write_colmap_workspace,
    photos_of_another_size,
)
from backend.services.reconstruction.diagnostics import _store_reprojection_errors
from backend.services.reconstruction.georef import _compute_geo_transform
from backend.services.reconstruction.paths import _splat_output_path, _splat_thumbnail_path
from backend.services.reconstruction.remote import _run_remote_pipeline
from backend.services.reconstruction.splat_artifacts import _generate_lod
from backend.services.reconstruction.state import (
    _ERROR_MSG_MAX_CHARS,
    _log_rec,
    _update_rec,
    discard_rec_log,
)
from backend.services.splat_backends import (
    ReconstructionCancelled,
    TrainerConfig,
    TrainerUnavailableError,
    get_training_backend,
)


def _splat_backend_name(accelerator_kind: str) -> str | None:
    if accelerator_kind == "metal":
        return "metal_msplat"
    if accelerator_kind == "cuda":
        return "cuda_gsplat"
    return None


def _filter_images_to_target_area(images: list, geom_geojson: str) -> list:
    """Return images whose GPS position falls inside the target area polygon."""
    polygon = shape(json.loads(geom_geojson))
    return [
        img for img in images
        if img.latitude is not None and img.longitude is not None
        and Point(img.longitude, img.latitude).within(polygon)
    ]


def _run_gsplat(
    colmap_dir: Path,
    output_path: Path,
    preset_cfg: dict | TrainerConfig,
    progress_cb,
    cancel: threading.Event,
    picture: Path | None = None,
) -> dict:
    """Train a Gaussian splat. Returns {gaussian_count, psnr, ssim, training_metrics}.

    ``picture`` is where to draw the finished scene; no file there means it could not be drawn.
    """
    backend = get_training_backend()
    if not backend.is_available():
        raise TrainerUnavailableError(
            "Gaussian-splat training skipped because no usable Gaussian-splat training backend "
            "is available for the detected accelerator. The reconstruction will complete with "
            "COLMAP sparse cloud only."
        )
    config = (
        preset_cfg
        if isinstance(preset_cfg, TrainerConfig)
        else TrainerConfig.from_preset(preset_cfg)
    )

    def on_step(step: str, pct: float) -> None:
        colmap_process.check_space(output_path.parent)
        progress_cb(step, pct)

    return backend.train(colmap_dir, output_path, config, on_step, cancel, picture=picture)


def images_for_run(
    db: DBSession, session_ids: list[int], target_area_geojson: str | None = None
) -> list[Image]:
    """The usable photos a new run of these sessions takes."""
    images = []
    for sid in session_ids:
        usable = db.query(Image).filter(
            Image.session_id == sid,
            Image.usable == True,  # noqa: E712
        ).all()
        # A manual frame selection overrides the session's usable pool.
        selected = {
            row.image_id
            for row in db.query(SessionFrameSelection).filter(
                SessionFrameSelection.session_id == sid
            )
        }
        images += [img for img in usable if not selected or img.id in selected]
    if target_area_geojson:
        images = _filter_images_to_target_area(images, target_area_geojson)
    return images


# RAM per trained pixel. msplat 1.1.4: 50 to 55 bytes measured on an M5 with 60 to 240 megapixels
# of pictures, once each was used. The CUDA trainer keeps them as 8-bit RGB.
_BYTES_PER_PIXEL = {"metal": 50, "cuda": 3}


def pictures_memory_bytes(images: list[Image], preset: str) -> int | None:
    """RAM that training keeps the pictures of a run in, or None if none are trained here."""
    if get_remote_worker_config()["enabled"] or not get_training_backend().is_available():
        return None
    kind = accelerator.detect().kind
    downscale = TrainerConfig.from_preset(
        resolve_reconstruction_preset(preset, kind)
    ).downscale_factor
    _, kept = photos_of_another_size(images)
    pixels = sum(
        img.width * img.height for img in images
        if img.width and img.height
        and (kept is None or (img.width, img.height) == (kept.width, kept.height))
    )
    return round(pixels / downscale**2 * _BYTES_PER_PIXEL.get(kind, 3))


def start_reconstruction(
    session_id: int,
    preset: str,
    db: DBSession,
    *,
    target_area_geojson: str | None = None,
    source_session_ids: list[int] | None = None,
    parent_reconstruction_id: int | None = None,
    selected_image_ids: list[int] | None = None,
) -> Reconstruction:
    """Create Reconstruction record and enqueue a background job. Returns the record."""
    running = db.query(Reconstruction).filter(
        Reconstruction.session_id == session_id,
        Reconstruction.status.in_(LIVE_RECONSTRUCTION_STATUSES),
    ).first()
    if running:
        raise AlreadyRunningError(
            f"Reconstruction {running.id} already in progress for session {session_id}"
        )

    if selected_image_ids is not None:
        # A rerun or restart supplies an immutable selection, possibly across the
        # sessions of a merge.  Do not read or alter any session-level selection.
        selected_ids = set(selected_image_ids)
        images = db.query(Image).filter(
            Image.session_id.in_({session_id, *(source_session_ids or [])}),
            Image.usable == True,  # noqa: E712
            Image.id.in_(selected_ids),
        ).all()
        if len(images) != len(selected_ids):
            raise ValueError("Selection includes unavailable or unusable images")
        if target_area_geojson:
            images = _filter_images_to_target_area(images, target_area_geojson)
    else:
        images = images_for_run(db, source_session_ids or [session_id], target_area_geojson)

    if not images:
        raise ValueError("No usable images in session")

    cfg = get_config()
    rec = Reconstruction(
        session_id=session_id,
        preset=preset,
        status="pending",
        frames_used=len(images),
        source_session_ids=json.dumps(source_session_ids) if source_session_ids else None,
        parent_reconstruction_id=parent_reconstruction_id,
    )
    db.add(rec)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        if "reconstructions.session_id" not in str(exc.orig):
            raise
        raise AlreadyRunningError(
            f"Reconstruction already in progress for session {session_id}"
        ) from exc
    db.refresh(rec)
    discard_rec_log(rec.id)

    colmap_dir = Path(cfg.data_dir) / "colmap" / str(rec.id)
    rec.colmap_dir = str(colmap_dir)
    db.commit()
    db.refresh(rec)

    for img in images:
        db.add(ReconstructionFrame(reconstruction_id=rec.id, image_id=img.id))
    db.commit()

    image_ids = [img.id for img in images]

    # Enqueue persistent job instead of daemon thread
    enqueue(
        RECONSTRUCTION,
        rec.id,
        payload={"preset": preset, "colmap_dir": str(colmap_dir), "image_ids": image_ids},
        priority=10,
        max_attempts=2,
    )

    db.refresh(rec)
    return rec


def cancel_reconstruction(reconstruction_id: int) -> None:
    """Signal the reconstruction to stop and terminate its running COLMAP subprocess.

    Cancelling the job queue entry sets the cancel Event the pipeline polls; that
    stops Gaussian Splatting between iterations and ends a COLMAP step. The caller may
    delete the run's files next, so this waits for COLMAP to be gone.
    """
    from backend.services.job_queue import cancel_job as _cancel_job
    db = SessionLocal()
    try:
        entry = (
            db.query(JobQueueEntry)
            .filter(
                JobQueueEntry.job_type == "reconstruction",
                JobQueueEntry.target_id == reconstruction_id,
                JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
            )
            .first()
        )
        running = entry is not None and entry.status == "running"
        if entry is not None:
            _cancel_job(entry.id)
    finally:
        db.close()
    if running:
        colmap_process.idle.wait(timeout=6)


def _settle_stopped(db: DBSession, entry, checkpoint: Path | None = None) -> None:
    """Record why a run stopped: the user cancelled it, or else the app is closing."""
    db.rollback()  # to read what the canceller has just written
    status = db.query(JobQueueEntry.status).filter(JobQueueEntry.id == entry.id).scalar()
    saved = {"splat_path": str(checkpoint)} if checkpoint else {}
    if status == "running":  # a user's cancel marks the entry first
        if saved:
            _update_rec(db, entry.target_id, **saved)
        _log_rec(entry.target_id, ORPHANED_BY_RESTART)
        raise JobNonRetryableError(ORPHANED_BY_RESTART)
    _update_rec(
        db, entry.target_id,
        status="cancelled",
        step="cancelled_checkpoint" if checkpoint else "cancelled",
        error_msg=(
            f"Cancelled by user; checkpoint saved to {checkpoint}"
            if checkpoint else "Cancelled by user"
        ),
        completed_at=datetime.now(UTC),
        **saved,
    )


def _log_camera_calibration(reconstruction_id: int, images: list, recon_cfg: dict) -> None:
    calibration = calibration_profile_for_images(
        images,
        recon_cfg.get("camera_profiles", []),
        get_config().image_width_px,
        get_config().image_height_px,
        get_config().fov_horizontal_deg,
        get_config().fov_vertical_deg,
        recon_cfg.get("camera_model", "PINHOLE"),
    )
    profile = calibration.get("profile")
    if profile:
        _log_rec(reconstruction_id, f"Camera calibration profile: {profile.get('name')}")
    suggested_model = calibration["suggested_colmap_camera_model"]
    configured_model = calibration["configured_colmap_camera_model"]
    if suggested_model != configured_model:
        _log_rec(
            reconstruction_id,
            "COLMAP camera model suggestion: "
            f"{suggested_model} (configured {configured_model})",
        )
    for warning in calibration["warnings"]:
        _log_rec(reconstruction_id, f"Camera calibration warning: {warning}")


def _run_pipeline(entry, db, cancel: threading.Event) -> None:
    """Job queue handler for reconstruction pipeline."""
    reconstruction_id = entry.target_id
    payload = entry.payload_json
    kw: dict = json.loads(payload) if payload else {}
    preset = kw.get("preset", "quick")
    colmap_dir = Path(kw.get("colmap_dir", ""))
    image_ids = kw.get("image_ids", [])
    remote_cfg = get_remote_worker_config()
    if remote_cfg["enabled"]:
        _run_remote_pipeline(entry, db, cancel, kw, remote_cfg)
        mark_complete(entry.id)
        return
    try:
        images = db.query(Image).filter(Image.id.in_(image_ids)).all()
        recon_cfg = get_reconstruction_config()
        selected_accelerator = accelerator.detect()
        camera_model = recon_cfg.get("camera_model", "PINHOLE")
        if (
            camera_model not in SUPPORTED_CAMERA_MODEL_NAMES
            and get_training_backend().is_available()
        ):
            # Training would reject it too, but only after COLMAP has run.
            raise RuntimeError(
                f"reconstruction.camera_model is {camera_model} in config.yaml, but splat "
                f"training needs {' or '.join(sorted(SUPPORTED_CAMERA_MODEL_NAMES))}. "
                "Change it and run again."
            )
        preset_cfg = resolve_reconstruction_preset(preset, selected_accelerator.kind)
        trainer_config = TrainerConfig.from_preset(preset_cfg)
        effective_splat_settings = {
            "preset": preset,
            "accelerator_kind": selected_accelerator.kind,
            "device": selected_accelerator.device,
            "splat_backend": _splat_backend_name(selected_accelerator.kind),
            **asdict(trainer_config),
        }

        _update_rec(
            db, reconstruction_id,
            status="running_colmap", step="writing workspace", progress_pct=2.0,
            effective_splat_settings=json.dumps(effective_splat_settings, sort_keys=True),
        )
        _log_rec(reconstruction_id, "COLMAP: starting")
        _log_camera_calibration(reconstruction_id, images, recon_cfg)
        left_out, kept = photos_of_another_size(images)
        if left_out:
            _log_rec(
                reconstruction_id,
                f"COLMAP warning: {left_out} of {len(images)} photos have another size than "
                f"{kept.filename} and will be left out.",
            )
        _write_colmap_workspace(colmap_dir, images)

        if cancel.is_set():
            _settle_stopped(db, entry)
            return

        def progress_cb(step: str, pct: float) -> None:
            _update_rec(db, reconstruction_id, step=step, progress_pct=pct)

        # Determine GPS presence + image count for spatial_matcher selection
        gps_images = [
            img for img in images
            if img.latitude is not None and img.longitude is not None
        ]
        frames_registered = _run_colmap(
            colmap_dir,
            progress_cb,
            cancel,
            images_have_gps=len(gps_images) == len(images) and len(images) > 0,
            image_count=len(images),
        )
        if cancel.is_set():
            _settle_stopped(db, entry)
            return
        _log_rec(reconstruction_id, "COLMAP: complete")
        _store_reprojection_errors(db, reconstruction_id, colmap_dir)

        geo = _compute_geo_transform(reconstruction_id, colmap_dir, images)
        _update_rec(
            db, reconstruction_id,
            geo_transform=json.dumps(geo) if geo else None,
            frames_registered=frames_registered,
        )

        _update_rec(
            db, reconstruction_id, status="running_gsplat", step="training", progress_pct=40.0,
        )
        _log_rec(reconstruction_id, "Gaussian Splatting: starting")

        splat_path = _splat_output_path(reconstruction_id)
        splat_path.parent.mkdir(parents=True, exist_ok=True)
        picture = _splat_thumbnail_path(reconstruction_id)

        try:
            picture.unlink(missing_ok=True)  # an earlier, deleted run can have had this number
            result = _run_gsplat(
                colmap_dir, splat_path, trainer_config, progress_cb, cancel, picture
            )
            training_metrics = result.get("training_metrics")
            _log_rec(reconstruction_id, "Gaussian Splatting: complete")
            _log_rec(reconstruction_id, "LOD generation: starting")
            preview, medium = _generate_lod(splat_path)
            _log_rec(reconstruction_id, "LOD generation: complete")

            drawn = picture.is_file()
            _log_rec(
                reconstruction_id,
                "Scene picture: saved" if drawn else "Scene picture: could not be drawn. "
                "The scene itself is complete.",
            )

            completed_at = datetime.now(UTC)
            _update_rec(
                db, reconstruction_id,
                status="complete",
                step="done",
                progress_pct=100.0,
                splat_path=str(splat_path),
                splat_preview_path=str(preview),
                splat_medium_path=str(medium),
                thumb_path=str(picture) if drawn else None,
                gaussian_count=result.get("gaussian_count"),
                psnr=result.get("psnr"),
                ssim=result.get("ssim"),
                training_metrics=json.dumps(training_metrics) if training_metrics else None,
                completed_at=completed_at,
            )
            _log_rec(reconstruction_id, "Pipeline complete")
        except ReconstructionCancelled:
            # Must precede the RuntimeError branch (it is a RuntimeError subclass):
            # a mid-training cancel is a failure, not a colmap_only completion.
            checkpoint_saved = splat_path.exists()
            if checkpoint_saved:
                _log_rec(
                    reconstruction_id,
                    f"Gaussian Splatting: cancellation checkpoint saved to {splat_path}",
                )
            _settle_stopped(db, entry, splat_path if checkpoint_saved else None)
        except TrainerUnavailableError as exc:
            # Nothing can train here, so the COLMAP result is the finished product.
            _log_rec(reconstruction_id, f"Gaussian Splatting skipped: {exc}")
            effective_splat_settings["splat_backend"] = None
            _update_rec(
                db, reconstruction_id,
                status="complete",
                step="colmap_only",
                progress_pct=100.0,
                effective_splat_settings=json.dumps(
                    effective_splat_settings, sort_keys=True
                ),
                completed_at=datetime.now(UTC),
            )
            _log_rec(reconstruction_id, "Pipeline complete (COLMAP only)")
        except RuntimeError as exc:
            # Matched by text because it is PyTorch's wording, not ours: it can arrive
            # as a plain RuntimeError from any library that uses the GPU.
            if "CUDA out of memory" in str(exc):
                message = "GPU ran out of memory — switch to 'quick' preset or reduce frame count"
                _update_rec(
                    db, reconstruction_id,
                    status="failed",
                    error_msg=message,
                    completed_at=datetime.now(UTC),
                )
                # The same preset would run out of memory again: fail, don't retry.
                raise JobNonRetryableError(message) from exc
            else:
                # Unsupported camera model, empty sparse model, missing frame, ...
                message = str(exc)[:_ERROR_MSG_MAX_CHARS]
                _update_rec(
                    db, reconstruction_id,
                    status="failed",
                    error_msg=message,
                    completed_at=datetime.now(UTC),
                )
                raise JobNonRetryableError(message) from exc

    except JobNonRetryableError:
        raise  # the failure is already recorded on the reconstruction row
    except Exception as exc:
        # Final, like every failure above: a retry would flip this 'failed' row back
        # to running_colmap while the queue entry read 'pending' in between.
        message = str(exc)[:_ERROR_MSG_MAX_CHARS]
        db.rollback()  # a failed flush leaves the session unusable until rolled back
        _update_rec(
            db, reconstruction_id,
            status="failed",
            error_msg=message,
            completed_at=datetime.now(UTC),
        )
        raise JobNonRetryableError(message) from exc
    else:
        mark_complete(entry.id)
