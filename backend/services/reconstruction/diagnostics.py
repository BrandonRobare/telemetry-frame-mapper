"""Registration diagnostics, reprojection errors and dense rerun planning."""

from __future__ import annotations

import math
from pathlib import Path

from sqlalchemy import func
from sqlalchemy.orm import Session as DBSession

from backend.core.config import get_reconstruction_config
from backend.db.models import Image, Reconstruction, ReconstructionFrame
from backend.db.models import Session as SessionModel
from backend.services.colmap_io import _pick_best_submodel, images_by_workspace_name
from backend.services.reconstruction.colmap import _registered_image_names


def _longest_gap(images: list[Image], placed_ids: set[int]) -> dict | None:
    """The most photos in a row, by capture time, that were not placed."""
    best: list[Image] = []
    current: list[Image] = []
    for img in images:
        current = [] if img.id in placed_ids else [*current, img]
        if len(current) > len(best):
            best = current
    if not best:
        return None
    return {"count": len(best), "first": best[0].filename, "last": best[-1].filename}


def _placed_by_session(db: DBSession, images: list[Image], placed_ids: set[int]) -> list[dict]:
    session_ids = sorted({img.session_id for img in images})
    names = dict(
        db.query(SessionModel.id, SessionModel.name).filter(SessionModel.id.in_(session_ids)).all()
    )
    result = []
    for sid in session_ids:
        own = [img for img in images if img.session_id == sid]
        result.append({
            "session_id": sid,
            "name": names.get(sid),
            "total": len(own),
            "placed": sum(img.id in placed_ids for img in own),
            "longest_gap": _longest_gap(own, placed_ids),
        })
    return result


def sessions_left_out(db: DBSession, recs: list[Reconstruction]) -> dict[int, list[int]]:
    """For each finished merge, the sessions without a single placed photo.

    Read from the stored per-photo errors, so a list of runs needs no COLMAP files. A run
    without any (from a remote worker, or an old one) says nothing. The sessions come from
    the run's photos: source_session_ids can name one that is deleted, or that has another
    id since it was restored from an archive.
    """
    merges = [rec.id for rec in recs if rec.source_session_ids and rec.status == "complete"]
    if not merges:
        return {}
    placed: dict[int, dict[int, bool]] = {}
    for rec_id, session_id, count in (
        db.query(
            ReconstructionFrame.reconstruction_id,
            Image.session_id,
            func.count(ReconstructionFrame.colmap_error_px),
        )
        .join(Image, Image.id == ReconstructionFrame.image_id)
        .filter(ReconstructionFrame.reconstruction_id.in_(merges))
        .group_by(ReconstructionFrame.reconstruction_id, Image.session_id)
        .order_by(Image.session_id)
    ):
        placed.setdefault(rec_id, {})[session_id] = count > 0
    return {
        rec_id: [sid for sid, found in sessions.items() if not found]
        for rec_id, sessions in placed.items()
        if any(sessions.values())
    }


def build_reconstruction_diagnostics(db: DBSession, rec: Reconstruction) -> dict:
    """Build post-COLMAP diagnostics for registered/unregistered frames."""
    frames = db.query(ReconstructionFrame).filter(
        ReconstructionFrame.reconstruction_id == rec.id
    ).all()
    image_ids = [frame.image_id for frame in frames]
    images = []
    if image_ids:
        images = (
            db.query(Image)
            .filter(Image.id.in_(image_ids))
            .order_by(Image.timestamp, Image.id)
            .all()
        )
    frame_by_image_id = {frame.image_id: frame for frame in frames}
    # Without the model there is no telling which photos were placed: not the same as none.
    model_found = bool(rec.colmap_dir) and (
        _pick_best_submodel(Path(rec.colmap_dir) / "sparse") / "images.txt"
    ).is_file()
    if not model_found:
        return _diagnostics_without_model(rec, len(images))
    registered_names = _registered_image_names(Path(rec.colmap_dir))
    image_by_name = images_by_workspace_name(images)
    registered_ids = {
        image_by_name[name].id for name in registered_names if name in image_by_name
    }

    def image_payload(img: Image, registered: bool) -> dict:
        frame = frame_by_image_id.get(img.id)
        return {
            "id": img.id,
            "filename": img.filename,
            "timestamp": img.timestamp_iso,
            "latitude": img.latitude,
            "longitude": img.longitude,
            "altitude_m": img.altitude_m,
            "colmap_error_px": frame.colmap_error_px if frame else None,
            "registered": registered,
        }

    registered = [image_payload(img, True) for img in images if img.id in registered_ids]
    unregistered = [
        image_payload(img, False) for img in images if img.id not in registered_ids
    ]
    total = len(images)
    registered_count = len(registered)
    unregistered_count = len(unregistered)
    registration_pct = (registered_count / total * 100.0) if total else 0.0

    timeline = []
    bucket_count = min(12, max(1, total))
    if total:
        for bucket_idx in range(bucket_count):
            start = math.floor(bucket_idx * total / bucket_count)
            end = math.floor((bucket_idx + 1) * total / bucket_count)
            chunk = images[start:end]
            unreg = [img for img in chunk if img.id not in registered_ids]
            timeline.append({
                "bucket": bucket_idx,
                "start_index": start,
                "end_index": max(start, end - 1),
                "total": len(chunk),
                "unregistered": len(unreg),
                "unregistered_pct": (len(unreg) / len(chunk) * 100.0) if chunk else 0.0,
            })

    map_heatmap = [
        {
            "id": item["id"],
            "filename": item["filename"],
            "latitude": item["latitude"],
            "longitude": item["longitude"],
            "weight": 1,
        }
        for item in unregistered
        if item["latitude"] is not None and item["longitude"] is not None
    ]

    suggestions = []
    if total == 0:
        suggestions.append({
            "code": "no_frames",
            "title": "No frames were selected",
            "detail": "Select usable frames before starting reconstruction.",
            "setting": None,
        })
    elif registered_count == 0:
        suggestions.extend([
            {
                "code": "try_exhaustive_guided",
                "title": "Run exhaustive guided matching",
                "detail": (
                    "No images registered. Exhaustive guided matching often recovers weak "
                    "overlap at the cost of runtime."
                ),
                "setting": {"matcher": "exhaustive_guided"},
            },
            {
                "code": "more_overlap",
                "title": "Increase overlap or reduce frame stride",
                "detail": (
                    "Extract frames more frequently or fly with higher forward/side overlap "
                    "so adjacent views share more features."
                ),
                "setting": {"default_video_fps": "increase"},
            },
        ])
    elif unregistered_count:
        suggestions.append({
            "code": "retry_guided",
            "title": "Retry with guided matching",
            "detail": (
                "Some frames did not register. Guided matching can add geometrically "
                "consistent correspondences after the first match pass."
            ),
            "setting": {"matcher": "sequential_guided"},
        })
        if registration_pct < 70.0:
            suggestions.append({
                "code": "increase_features",
                "title": "Extract more SIFT features",
                "detail": (
                    "Raise SIFT max features for texture-poor or high-altitude footage, "
                    "then rerun reconstruction."
                ),
                "setting": {"sift_max_features": "increase"},
            })
        suggestions.append({
            "code": "higher_overlap",
            "title": "Use higher overlap / lower frame stride",
            "detail": (
                "Clusters of unregistered frames usually indicate insufficient overlap, "
                "motion blur, or abrupt viewpoint changes."
            ),
            "setting": {"frame_stride": "reduce"},
        })
    else:
        suggestions.append({
            "code": "all_registered",
            "title": "All selected frames registered",
            "detail": "No matching changes are suggested for this run.",
            "setting": None,
        })

    return {
        "reconstruction_id": rec.id,
        "summary": {
            "frames_used": total,
            "registered_count": registered_count,
            "unregistered_count": unregistered_count,
            "registration_pct": registration_pct,
            "matcher": get_reconstruction_config().get("matcher", "exhaustive"),
        },
        "model_found": True,
        "sessions": _placed_by_session(db, images, registered_ids),
        "registered_images": registered,
        "unregistered_images": unregistered,
        "timeline_heatmap": timeline,
        "map_heatmap": map_heatmap,
        "suggestions": suggestions,
    }


def _diagnostics_without_model(rec: Reconstruction, total: int) -> dict:
    count = rec.frames_registered
    return {
        "reconstruction_id": rec.id,
        "summary": {
            "frames_used": total,
            "registered_count": count,
            "unregistered_count": None if count is None else max(0, total - count),
            "registration_pct": (
                None if count is None or not total else min(100.0, count / total * 100.0)
            ),
            "matcher": get_reconstruction_config().get("matcher", "exhaustive"),
        },
        "model_found": False,
        "sessions": [],
        "registered_images": [],
        "unregistered_images": [],
        "timeline_heatmap": [],
        "map_heatmap": [],
        "suggestions": [],
    }


def plan_dense_rerun(db: DBSession, rec: Reconstruction) -> dict:
    """Find weak source-frame spans and a denser, viable child selection.

    COLMAP's per-frame error is the only registration evidence used here.  A
    null error means the frame was not registered *only when at least one
    source frame has a parsed error*, avoiding guesses from incomplete output.
    """
    if rec.source_session_ids:
        raise ValueError("Dense rerun currently supports single-session reconstructions only")
    if rec.status != "complete":
        raise ValueError("Reconstruction must be complete before planning a dense rerun")

    cfg = get_reconstruction_config().get("dense_rerun", {})
    min_run = max(1, int(cfg.get("min_weak_run_frames", 2)))
    error_threshold = float(cfg.get("high_reprojection_error_px", 2.0))
    context = max(0, int(cfg.get("context_frames", 1)))

    source_frames = db.query(ReconstructionFrame).filter(
        ReconstructionFrame.reconstruction_id == rec.id
    ).all()
    source_ids = {frame.image_id for frame in source_frames}
    if not source_ids:
        raise ValueError("Reconstruction has no recorded source frames")
    frame_by_id = {frame.image_id: frame for frame in source_frames}
    if not any(frame.colmap_error_px is not None for frame in source_frames):
        raise ValueError("Per-frame reprojection data is unavailable; cannot identify weak areas")

    images = db.query(Image).filter(
        Image.session_id == rec.session_id
    ).order_by(Image.timestamp, Image.id).all()
    source_images = [image for image in images if image.id in source_ids]
    if len(source_images) != len(source_ids):
        raise ValueError("Some source frames are no longer available in the session")

    weak_runs: list[list[Image]] = []
    current: list[Image] = []
    for image in source_images:
        error = frame_by_id[image.id].colmap_error_px
        weak = error is None or error >= error_threshold
        if weak:
            current.append(image)
        elif current:
            if len(current) >= min_run:
                weak_runs.append(current)
            current = []
    if len(current) >= min_run:
        weak_runs.append(current)
    if not weak_runs:
        raise ValueError("No weak registration span meets the configured rerun threshold")

    index_by_id = {image.id: index for index, image in enumerate(images)}
    rerun_ids = set(source_ids)
    spans = []
    for run in weak_runs:
        start = max(0, index_by_id[run[0].id] - context)
        end = min(len(images), index_by_id[run[-1].id] + context + 1)
        added = [
            image.id for image in images[start:end] if image.usable and image.id not in source_ids
        ]
        rerun_ids.update(added)
        spans.append({
            "source_image_ids": [image.id for image in run],
            "candidate_image_ids": [image.id for image in images[start:end] if image.usable],
            "added_image_ids": added,
            "start_image_id": run[0].id,
            "end_image_id": run[-1].id,
        })
    if len(rerun_ids) == len(source_ids):
        raise ValueError("Weak areas have no additional usable frames for a denser rerun")

    return {
        "reconstruction_id": rec.id,
        "preset": rec.preset,
        "thresholds": {
            "min_weak_run_frames": min_run,
            "high_reprojection_error_px": error_threshold,
            "context_frames": context,
        },
        "source_image_ids": [image.id for image in source_images],
        "rerun_image_ids": [image.id for image in images if image.id in rerun_ids],
        "added_image_ids": [image.id for image in images if image.id in rerun_ids - source_ids],
        "weak_spans": spans,
    }


def _store_reprojection_errors(db: DBSession, reconstruction_id: int, colmap_dir: Path) -> None:
    """Read COLMAP TXT output and write per-frame mean reprojection error to DB."""
    best = _pick_best_submodel(colmap_dir / "sparse")
    points3d_txt = best / "points3D.txt"
    images_txt = best / "images.txt"
    if not points3d_txt.exists() or not images_txt.exists():
        return

    # Build {point3d_id: error} from points3D.txt
    errors: dict[int, float] = {}
    for line in points3d_txt.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) >= 8:
            errors[int(parts[0])] = float(parts[7])

    # Parse images.txt (two lines per image after comments)
    name_to_error: dict[str, float | None] = {}
    text = images_txt.read_text(encoding="utf-8")
    raw_lines = [line for line in text.splitlines() if not line.startswith("#")]
    i = 0
    while i < len(raw_lines):
        header = raw_lines[i].strip()
        if not header:
            i += 1
            continue
        name = header.split(maxsplit=9)[9]  # a file name can have spaces
        i += 1
        points_line = raw_lines[i].strip() if i < len(raw_lines) else ""
        i += 1
        tokens = points_line.split()
        valid = [
            errors[int(tokens[j])]
            for j in range(2, len(tokens), 3)
            if tokens[j] != "-1" and int(tokens[j]) in errors
        ]
        name_to_error[name] = sum(valid) / len(valid) if valid else None

    # Load frames and images for this reconstruction
    frames = db.query(ReconstructionFrame).filter(
        ReconstructionFrame.reconstruction_id == reconstruction_id
    ).all()
    image_ids = [f.image_id for f in frames]
    images = db.query(Image).filter(Image.id.in_(image_ids)).all()
    image_by_name = images_by_workspace_name(images)
    frame_map = {f.image_id: f for f in frames}

    for name, error in name_to_error.items():
        image = image_by_name.get(name)
        if image is not None and image.id in frame_map:
            frame_map[image.id].colmap_error_px = error

    db.commit()
