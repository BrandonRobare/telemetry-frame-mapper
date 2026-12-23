"""Files derived from a trained splat: LODs, thumbnail and coverage gaps."""

from __future__ import annotations

import json
from pathlib import Path

from backend.core.config import get_render_config
from backend.services import ply_io, splat_trainer
from backend.services.reconstruction.paths import (
    _lod_paths,
    _splat_output_path,
    _splat_thumbnail_path,
)


def _compute_coverage_gaps(
    splat_path: Path, reconstruction_id: int, voxel_size_m: float = 0.5
) -> tuple[list[dict], Path]:
    """Voxelize Gaussian positions from .ply and classify sparse cells.

    Returns (cells, output_path). The cache is stored next to the reconstruction
    artifact instead of under cfg.exports_dir so settings changes do not stale
    the cached path.
    """
    rec_id_segment = str(int(reconstruction_id))
    output_path = splat_path.resolve().parent / f"coverage_gaps_{rec_id_segment}.json"
    import numpy as np

    columns = ply_io.read_vertex_columns(splat_path)
    x, y, z = (columns[axis].astype(np.float64) for axis in "xyz")
    if x.size == 0:
        return [], output_path

    xi = ((x - x.min()) / voxel_size_m).astype(int)
    yi = ((y - y.min()) / voxel_size_m).astype(int)
    zi = ((z - z.min()) / voxel_size_m).astype(int)

    coords = np.stack([xi, yi, zi], axis=1)
    unique_voxels, counts = np.unique(coords, axis=0, return_counts=True)

    median_count = float(np.median(counts))

    cells = []
    for (vx, vy, vz), count in zip(unique_voxels, counts, strict=True):
        ratio = count / median_count
        if ratio >= 0.40:
            continue
        if ratio < 0.05:
            level = "very_sparse"
        elif ratio < 0.25:
            level = "thin"
        else:
            level = "sparse"
        cells.append({
            "x": float(x.min() + vx * voxel_size_m),
            "y": float(y.min() + vy * voxel_size_m),
            "z": float(z.min() + vz * voxel_size_m),
            "size": voxel_size_m,
            "level": level,
        })

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(cells))
    return cells, output_path


def compute_coverage_gaps(
    splat_path: Path,
    reconstruction_id: int,
    voxel_size_m: float = 0.5,
) -> tuple[list[dict], Path]:
    return _compute_coverage_gaps(
        splat_path,
        reconstruction_id,
        voxel_size_m=voxel_size_m,
    )


def _generate_lod(splat_path: Path) -> tuple[Path, Path]:
    """Return (preview_path, medium_path) — opacity-pruned variants using configured ratios."""
    render_cfg = get_render_config()
    preview_ratio = float(render_cfg.get("lod_preview_ratio", 0.10))
    medium_ratio = float(render_cfg.get("lod_medium_ratio", 0.50))
    preview, medium = _lod_paths(splat_path)
    ply_io.prune_by_opacity(splat_path, preview, keep_ratio=preview_ratio)
    ply_io.prune_by_opacity(splat_path, medium, keep_ratio=medium_ratio)
    return preview, medium


def _generate_thumbnail(splat_path: Path, out_path: Path) -> Path | None:
    """Render a JPEG thumbnail of the splat at the configured size/quality.

    Best-effort: returns out_path on success, None when the GPU stack is
    unavailable or rendering fails (the trainer never raises here)."""
    render_cfg = get_render_config()
    size = int(render_cfg.get("thumbnail_size_px", 512))
    quality = int(render_cfg.get("thumbnail_quality", 85))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    return splat_trainer.render_thumbnail(splat_path, out_path, width=size, height=size,
                                          quality=quality)


def _shared_splat_artifacts(reconstruction_id: int) -> dict[str, str | None] | None:
    """Return the artifact paths a remote worker left on shared storage, or None.

    The worker protocol reports metrics only (docs/SETUP.md); the worker writes the
    splat to the same exports/<id>/splat.ply a local run uses, so the paths are
    resolved here rather than taken from the worker. None means the splat is
    missing. LODs the worker did not write are derived from its splat exactly as a
    local run derives them; a thumbnail is recorded only if the worker rendered one.
    """
    splat_path = _splat_output_path(reconstruction_id)
    if not splat_path.is_file():
        return None
    preview, medium = _lod_paths(splat_path)
    if not (preview.is_file() and medium.is_file()):
        preview, medium = _generate_lod(splat_path)
    thumb = _splat_thumbnail_path(reconstruction_id)
    return {
        "splat_path": str(splat_path),
        "splat_preview_path": str(preview),
        "splat_medium_path": str(medium),
        "thumb_path": str(thumb) if thumb.is_file() else None,
    }
