"""Voxel change detection between two reconstructions and its job."""

from __future__ import annotations

import json
import threading
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy.orm import Session as DBSession

from backend.core.config import get_config
from backend.core.paths import confine_path
from backend.db.models import Reconstruction, SessionComparison
from backend.services.colmap_io import _pick_best_submodel
from backend.services.errors import NotFoundError
from backend.services.job_queue import SESSION_COMPARISON, enqueue, mark_complete
from backend.services.reconstruction.georef import (
    _require_geo_transform,
    _utm_epsg,
    _world_points_to_utm,
)
from backend.services.reconstruction.pointcloud import (
    _load_ply_positions_and_colors,
    _read_colmap_points3d,
)
from backend.services.reconstruction.state import _ERROR_MSG_MAX_CHARS


def _load_las_positions_and_colors(pointcloud_path: Path) -> tuple:
    """Return (Nx3 float64 XYZ, Nx3 uint8 RGB or None) from a LAS/LAZ file."""
    import laspy
    import numpy as np

    las = laspy.read(pointcloud_path)
    xyz = np.column_stack([las.x, las.y, las.z]).astype(np.float64)
    if not {"red", "green", "blue"} <= set(las.point_format.dimension_names):
        return xyz, None

    rgb = np.column_stack([las.red, las.green, las.blue]).astype(np.float64)
    # Point formats 2/3/5 always allocate the colour dimensions, so an all-zero
    # block means "never populated" rather than "black" — grey beats a black raster.
    if not rgb.any():
        return xyz, None
    # LAS colour is nominally 16-bit (our own export scales 8-bit up by 257),
    # but some producers leave 8-bit values in the field unscaled.
    if rgb.max() > 255:
        rgb /= 257.0
    return xyz, np.clip(rgb, 0, 255).astype(np.uint8)


def _load_las_positions(pointcloud_path: Path):
    """Positions only. Change detection voxelises this result and needs Nx3."""
    return _load_las_positions_and_colors(pointcloud_path)[0]


def _reproject_utm_points(points, source_geo: dict, target_geo: dict):
    import numpy as np
    from pyproj import Transformer

    source_epsg = _utm_epsg(str(source_geo.get("utm_zone", "")))
    target_epsg = _utm_epsg(str(target_geo.get("utm_zone", "")))
    if source_epsg is None or target_epsg is None or source_epsg == target_epsg:
        return points

    transformer = Transformer.from_crs(source_epsg, target_epsg, always_xy=True)
    x, y = transformer.transform(points[:, 0], points[:, 1])
    return np.column_stack([x, y, points[:, 2]]).astype(np.float64)


# Shown with every comparison. The stored fit error cannot detect a shift shared by a
# whole flight, so a small error is no reason to leave this out.
ALIGNMENT_WARNING = (
    "Each date was placed by its own GPS, so a site that did not change can still look "
    "different. Treat every difference as a possible change."
)


def _splat_file(rec: Reconstruction) -> Path | None:
    path = Path(rec.splat_path) if rec.splat_path else None
    return path if path and path.exists() else None


def _sparse_file(rec: Reconstruction) -> Path | None:
    """COLMAP's sparse points: this app's LAS export of them, or the model itself."""
    if rec.pointcloud_path and Path(rec.pointcloud_path).exists():
        return Path(rec.pointcloud_path)
    if rec.colmap_dir:
        path = _pick_best_submodel(Path(rec.colmap_dir) / "sparse") / "points3D.txt"
        return path if path.exists() else None
    return None


def _shared_point_source(rec_a: Reconstruction, rec_b: Reconstruction) -> str:
    """The kind of points both runs have. The two kinds differ even for one unchanged site."""
    if _splat_file(rec_a) and _splat_file(rec_b):
        return "splat"
    if _sparse_file(rec_a) and _sparse_file(rec_b):
        return "sparse"
    raise RuntimeError("These runs have no points of the same kind left to compare")


def _load_reconstruction_points_utm(
    rec: Reconstruction, source: str, target_geo: dict | None = None
) -> tuple:
    # A voxel diff is only meaningful in a shared map frame: two non-georeferenced
    # reconstructions sit in unrelated COLMAP frames, so refuse rather than diff them.
    geo = _require_geo_transform(rec.geo_transform, "Change detection", rec.id)
    path = _splat_file(rec) if source == "splat" else _sparse_file(rec)
    if path is None:
        raise RuntimeError(f"Reconstruction {rec.id} has no {source} points")
    if source == "splat":
        points = _world_points_to_utm(_load_ply_positions_and_colors(path)[0], geo)
    elif path.name == "points3D.txt":
        points = _world_points_to_utm(_read_colmap_points3d(path)[0], geo)
    else:
        points = _load_las_positions(path)

    if target_geo is not None:
        points = _reproject_utm_points(points, geo, target_geo)
    return points, geo


def _sort_voxel_rows(rows) -> tuple:
    """Sort Nx3 integer rows by (x, y, z); flag each row equal to the one before.

    Sorting by column avoids packing three coordinates into one integer key, which
    could overflow and collide.
    """
    import numpy as np

    order = np.lexsort((rows[:, 2], rows[:, 1], rows[:, 0]))
    rows = rows[order]
    repeat = np.zeros(len(rows), dtype=bool)
    repeat[1:] = (rows[1:] == rows[:-1]).all(axis=1)
    return rows, repeat, order


def _voxelize_points(points, voxel_size_m: float):
    """Occupied voxel indices as distinct, sorted Nx3 int64 rows."""
    import numpy as np

    if len(points) == 0:
        return np.empty((0, 3), dtype=np.int64)
    rows, repeat, _ = _sort_voxel_rows(np.floor(points / voxel_size_m).astype(np.int64))
    return rows[~repeat]


def _diff_voxels(voxels_a, voxels_b) -> tuple:
    """Return (new, removed) rows. Both inputs must already be distinct."""
    import numpy as np

    rows, repeat, order = _sort_voxel_rows(np.concatenate([voxels_a, voxels_b]))
    alone = ~repeat
    alone[:-1] &= ~repeat[1:]
    from_a = order < len(voxels_a)
    return rows[alone & ~from_a], rows[alone & from_a]


def _cells_from_voxels(voxels, voxel_size_m: float, change_type: str) -> list[dict]:
    import numpy as np

    cells = []
    # One row at a time: converting the whole array would hold a second copy.
    for vx, vy, vz in map(np.ndarray.tolist, voxels):
        cells.append({
            "x": (vx + 0.5) * voxel_size_m,
            "y": (vy + 0.5) * voxel_size_m,
            "z": (vz + 0.5) * voxel_size_m,
            "size": voxel_size_m,
            "type": change_type,
        })
    return cells


def _compute_voxel_diff(
    rec_a: Reconstruction,
    rec_b: Reconstruction,
    output_path: Path,
    *,
    voxel_size_m: float = 0.5,
) -> dict:
    cfg = get_config()
    output_path = confine_path(output_path, Path(cfg.exports_dir))
    source = _shared_point_source(rec_a, rec_b)
    points_a, geo_a = _load_reconstruction_points_utm(rec_a, source)
    points_b, _ = _load_reconstruction_points_utm(rec_b, source, target_geo=geo_a)
    voxels_a = _voxelize_points(points_a, voxel_size_m)
    voxels_b = _voxelize_points(points_b, voxel_size_m)

    new_voxels, removed_voxels = _diff_voxels(voxels_a, voxels_b)
    diff = {
        "comparison": {
            "session_a_id": rec_a.session_id,
            "session_b_id": rec_b.session_id,
            "reconstruction_a_id": rec_a.id,
            "reconstruction_b_id": rec_b.id,
        },
        "voxel_size_m": voxel_size_m,
        "point_source": source,
        "utm_zone": geo_a.get("utm_zone"),
        "summary": {
            "a_cells": len(voxels_a),
            "b_cells": len(voxels_b),
            "new_count": len(new_voxels),
            "removed_count": len(removed_voxels),
        },
        "new": _cells_from_voxels(new_voxels, voxel_size_m, "new"),
        "removed": _cells_from_voxels(removed_voxels, voxel_size_m, "removed"),
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(diff, indent=2), encoding="utf-8")
    return diff


def diff_to_geojson(diff: dict) -> dict:
    transformer = None
    epsg = _utm_epsg(str(diff.get("utm_zone") or ""))
    if epsg is not None:
        from pyproj import Transformer

        transformer = Transformer.from_crs(epsg, 4326, always_xy=True)

    features = []
    for change_type in ("new", "removed"):
        for cell in diff.get(change_type, []):
            x = float(cell["x"])
            y = float(cell["y"])
            z = float(cell["z"])
            if transformer is not None:
                lon, lat = transformer.transform(x, y)
                coordinates = [lon, lat, z]
            else:
                coordinates = [x, y, z]
            features.append({
                "type": "Feature",
                "properties": {
                    "type": change_type,
                    "size": cell["size"],
                },
                "geometry": {
                    "type": "Point",
                    "coordinates": coordinates,
                },
            })

    return {
        "type": "FeatureCollection",
        "features": features,
        "properties": {
            "summary": diff.get("summary", {}),
            "comparison": diff.get("comparison", {}),
            "warning": diff.get("warning"),
            "captured_a": diff.get("captured_a"),
            "captured_b": diff.get("captured_b"),
            "point_source": diff.get("point_source"),
        },
    }


def start_session_comparison(
    session_a_id: int,
    session_b_id: int,
    reconstruction_a_id: int,
    reconstruction_b_id: int,
    db: DBSession,
    *,
    voxel_size_m: float = 0.5,
) -> SessionComparison:
    rec_a = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_a_id).first()
    rec_b = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_b_id).first()
    if rec_a is None or rec_b is None:
        raise NotFoundError("Reconstruction not found")
    if rec_a.session_id != session_a_id or rec_b.session_id != session_b_id:
        raise ValueError("Reconstruction does not belong to the requested session")
    if rec_a.status != "complete" or rec_b.status != "complete":
        raise ValueError("Both reconstructions must be complete before comparison")
    for rec in (rec_a, rec_b):
        _require_geo_transform(rec.geo_transform, "Change detection", rec.id)

    comparison = SessionComparison(
        session_a_id=session_a_id,
        session_b_id=session_b_id,
        reconstruction_a_id=reconstruction_a_id,
        reconstruction_b_id=reconstruction_b_id,
        status="pending",
    )
    db.add(comparison)
    db.commit()
    db.refresh(comparison)

    enqueue(
        SESSION_COMPARISON,
        comparison.id,
        payload={"voxel_size_m": voxel_size_m},
        priority=1,
    )
    return comparison


def _run_comparison_job(entry, db, cancel: threading.Event) -> None:
    """Job queue handler for session comparison."""
    comparison_id = entry.target_id
    payload = entry.payload_json
    kw: dict = json.loads(payload) if payload else {}
    voxel_size_m = kw.get("voxel_size_m", 0.5)

    comparison = (
        db.query(SessionComparison).filter(SessionComparison.id == comparison_id).first()
    )
    if comparison is None:
        return
    comparison.status = "running"
    comparison.error_msg = None
    db.commit()

    try:
        rec_a = db.query(Reconstruction).filter(
            Reconstruction.id == comparison.reconstruction_a_id
        ).first()
        rec_b = db.query(Reconstruction).filter(
            Reconstruction.id == comparison.reconstruction_b_id
        ).first()
        if rec_a is None or rec_b is None:
            raise RuntimeError("Comparison reconstruction missing")

        cfg = get_config()
        output_path = Path(cfg.exports_dir) / "comparisons" / str(comparison_id) / "diff.json"
        _compute_voxel_diff(rec_a, rec_b, output_path, voxel_size_m=voxel_size_m)
        if cancel.is_set():
            return
        comparison.diff_path = str(output_path)
        comparison.status = "complete"
        comparison.completed_at = datetime.now(UTC)
        db.commit()
        mark_complete(entry.id)
    except Exception as exc:
        db.query(SessionComparison).filter(SessionComparison.id == comparison_id).update({
            "status": "failed",
            "error_msg": str(exc)[:_ERROR_MSG_MAX_CHARS],
            "completed_at": datetime.now(UTC),
        })
        db.commit()
        raise
