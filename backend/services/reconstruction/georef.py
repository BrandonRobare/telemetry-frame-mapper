"""The solved COLMAP-to-UTM transform: loading it, requiring it and applying it."""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path

from backend.db.models import Reconstruction
from backend.services.colmap_io import _pick_best_submodel
from backend.services.reconstruction.state import _log_rec

logger = logging.getLogger(__name__)

# Identity transform used only as the downstream default for a *non*-georeferenced
# reconstruction: it renders point sources in COLMAP's local frame and attaches no
# CRS (utm_zone "unknown" -> _utm_epsg None). It is never stored in the DB — a
# reconstruction that could not be georeferenced keeps rec.geo_transform NULL.
_LOCAL_FRAME_GEO = {
    "scale": 1.0,
    "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    "translation": [0.0, 0.0, 0.0],
    "utm_zone": "unknown",
    "utm_origin": [0.0, 0.0],
}


def _extract_geo_transform(colmap_dir: Path) -> dict | None:
    """Return the persisted COLMAP->UTM transform, or None if none was solved.

    The solve (backend.services.georeferencing_solve) writes geo_transform.json
    only on success, so its absence means the reconstruction is not georeferenced.
    """
    geo_ref = colmap_dir / "geo_transform.json"
    if geo_ref.exists():
        return json.loads(geo_ref.read_text())
    return None


def _compute_geo_transform(reconstruction_id: int, colmap_dir: Path, images: list) -> dict | None:
    """Solve COLMAP-world -> UTM from camera centres and frame GPS (best effort).

    Returns the transform dict (and writes geo_transform.json) on success, or None
    when alignment is impossible/degenerate — logging the reason. Never raises.
    """
    from backend.services import georeferencing_solve

    sparse_dir = _pick_best_submodel(colmap_dir / "sparse")
    try:
        geo = georeferencing_solve.compute_geo_transform(colmap_dir, sparse_dir, images)
    except Exception as exc:  # best-effort: a solve failure must not fail the pipeline
        logger.warning("Georeferencing solve raised for reconstruction %s: %s",
                       reconstruction_id, exc, exc_info=True)
        _log_rec(reconstruction_id, f"Georeferencing failed: {exc}")
        return None
    if geo is None:
        _log_rec(reconstruction_id, "Georeferencing: not georeferenced (alignment failed)")
    else:
        _log_rec(
            reconstruction_id,
            f"Georeferencing: aligned to UTM {geo['utm_zone']} (scale {geo['scale']:.4g})",
        )
    return geo


def _utm_epsg(utm_zone: str) -> int | None:
    match = re.match(r"^(\d{1,2})([NS])$", utm_zone, re.IGNORECASE)
    if not match:
        return None
    zone = int(match.group(1))
    if zone < 1 or zone > 60:
        return None
    return (32600 if match.group(2).upper() == "N" else 32700) + zone


def _world_points_to_utm(points_xyz, geo: dict | None):
    import numpy as np

    if not geo or _utm_epsg(str(geo.get("utm_zone", ""))) is None:
        return points_xyz

    rotation = np.array(geo["rotation"], dtype=np.float64)
    translation = np.array(geo["translation"], dtype=np.float64)
    origin = np.array([geo["utm_origin"][0], geo["utm_origin"][1], 0.0], dtype=np.float64)
    transformed = float(geo["scale"]) * (points_xyz @ rotation.T) + translation + origin
    return transformed


class NotGeoreferencedError(ValueError):
    """A product needs map coordinates but the reconstruction has no solved geo-transform."""


def _require_geo_transform(
    geo_transform: str | dict | None,
    purpose: str,
    reconstruction_id: int | None = None,
) -> dict:
    """Return the solved COLMAP->UTM transform, or refuse *purpose*.

    *geo_transform* is a reconstruction's stored ``geo_transform`` column (JSON text)
    or the parsed dict. NULL means "not georeferenced": unlike
    _load_geo_transform_for_reconstruction this never substitutes _LOCAL_FRAME_GEO,
    so a product that must be in map coordinates is refused instead of being built
    from COLMAP's arbitrary frame. Raises NotGeoreferencedError (a ValueError).
    """
    geo = geo_transform
    if isinstance(geo, str):
        try:
            geo = json.loads(geo) if geo else None
        except ValueError:
            geo = None
    if isinstance(geo, dict) and _utm_epsg(str(geo.get("utm_zone", ""))) is not None:
        return geo
    subject = (
        f"reconstruction {reconstruction_id}" if reconstruction_id is not None
        else "the reconstruction"
    )
    raise NotGeoreferencedError(
        f"{purpose} requires a georeferenced reconstruction, but {subject} is not "
        "georeferenced (it has no solved geo-transform)"
    )


def _load_geo_transform_for_reconstruction(rec: Reconstruction) -> dict:
    """Return the reconstruction's UTM transform, or the local-frame default.

    Downstream point/mesh exporters always need a transform dict; a
    non-georeferenced reconstruction falls back to _LOCAL_FRAME_GEO (identity,
    no CRS) rather than None so those consumers render in the local frame.
    """
    if rec.geo_transform:
        return json.loads(rec.geo_transform)
    if rec.colmap_dir:
        return _extract_geo_transform(Path(rec.colmap_dir)) or _LOCAL_FRAME_GEO
    return _LOCAL_FRAME_GEO
