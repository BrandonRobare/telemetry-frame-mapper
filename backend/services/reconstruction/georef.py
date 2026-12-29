"""The solved COLMAP-to-UTM transform: loading it, requiring it and applying it."""

from __future__ import annotations

import json
import logging
import math
import re
from pathlib import Path

from backend.db.models import Image, Reconstruction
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
        return _parse_geo_transform(geo_ref.read_bytes())
    return None


def mixed_heights_warning(images: list[Image]) -> str | None:
    """What to say before fitting photos whose heights start from different levels."""
    kinds: dict[int, list[bool]] = {}
    for img in images:
        if img.latitude is not None and img.altitude_m is not None:
            kinds.setdefault(img.session_id, []).append(img.altitude_is_msl)
    # Between sessions the fit evens out the levels itself.
    mixed = [msl for own in kinds.values() if 0 < sum(own) < len(own) for msl in own]
    if not mixed:
        return None
    above_sea = sum(mixed)
    return (
        f"{above_sea} of {len(mixed)} photos only have a height above sea level, and the rest "
        "a height above take-off. Heights and tilt will be wrong."
    )


def _compute_geo_transform(reconstruction_id: int, colmap_dir: Path, images: list) -> dict | None:
    """Solve COLMAP-world -> UTM from camera centres and frame GPS (best effort).

    Returns the transform dict (and writes geo_transform.json) on success, or None
    when alignment is impossible/degenerate — logging the reason. Never raises.
    """
    from backend.services import georeferencing_solve

    if warning := mixed_heights_warning(images):
        _log_rec(reconstruction_id, f"Georeferencing warning: {warning}")
    sparse_dir = _pick_best_submodel(colmap_dir / "sparse")
    try:
        geo = georeferencing_solve.compute_geo_transform(colmap_dir, sparse_dir, images)
    except georeferencing_solve.GeoreferencingError as exc:
        _log_rec(reconstruction_id, f"Georeferencing: not georeferenced, because {exc}")
        return None
    except Exception as exc:  # best-effort: a solve failure must not fail the pipeline
        logger.warning("Georeferencing solve raised for reconstruction %s: %s",
                       reconstruction_id, exc, exc_info=True)
        _log_rec(reconstruction_id, f"Georeferencing failed: {exc}")
        return None
    _log_rec(
        reconstruction_id,
        f"Georeferencing: aligned to UTM {geo['utm_zone']} (scale {geo['scale']:.4g})",
    )
    for session_id, move in geo.get("height_moves_m", {}).items():
        what = f"moved by {move:+.1f} m" if move else "set the level"
        _log_rec(reconstruction_id, f"Georeferencing: heights of session {session_id} {what}")
    if "warning" in geo:
        _log_rec(reconstruction_id, f"Georeferencing warning: {geo['warning']}")
    return geo


def _utm_epsg(utm_zone: str) -> int | None:
    match = re.match(r"^(\d{1,2})([NS])$", utm_zone, re.IGNORECASE)
    if not match:
        return None
    zone = int(match.group(1))
    if zone < 1 or zone > 60:
        return None
    return (32600 if match.group(2).upper() == "N" else 32700) + zone


class NotGeoreferencedError(ValueError):
    """A product needs map coordinates but the reconstruction has no solved geo-transform."""


class DamagedGeoTransformError(NotGeoreferencedError):
    """A geo-transform is stored but cannot be used to place anything."""


_DAMAGED_MESSAGE = (
    "The stored geo-transform is damaged, so this reconstruction cannot be used as "
    "georeferenced; run the reconstruction again"
)


def _finite_numbers(value: object, length: int) -> bool:
    return (
        isinstance(value, list)
        and len(value) == length
        and all(type(v) in (int, float) and math.isfinite(v) for v in value)
    )


def _parse_geo_transform(raw: str | bytes | dict) -> dict:
    """The transform in *raw*, or DamagedGeoTransformError. Every reader goes through here."""
    try:
        geo = raw if isinstance(raw, dict) else json.loads(raw)
        rotation = geo["rotation"]
        zone = geo["utm_zone"]
        usable = (
            (zone == "unknown" or _utm_epsg(zone) is not None)
            and _finite_numbers([geo["scale"]], 1)
            and geo["scale"] > 0
            and _finite_numbers(geo["translation"], 3)
            and _finite_numbers(geo["utm_origin"], 2)
            and isinstance(rotation, list)
            and len(rotation) == 3
            and all(_finite_numbers(row, 3) for row in rotation)
        )
    except (KeyError, TypeError, ValueError, OverflowError, RecursionError) as exc:
        raise DamagedGeoTransformError(_DAMAGED_MESSAGE) from exc
    if not usable:
        raise DamagedGeoTransformError(_DAMAGED_MESSAGE)
    return geo


def placement_warning(*recs: Reconstruction | None) -> str | None:
    """Why a scene may be tilted on the map, for whatever is measured or exported from *recs*."""
    warnings: list[str] = []
    for rec in recs:
        if rec is None or not rec.geo_transform:
            continue
        try:
            warning = _parse_geo_transform(rec.geo_transform).get("warning")
        except DamagedGeoTransformError:
            continue
        if warning and warning not in warnings:
            warnings.append(warning)
    return " ".join(warnings) or None


def _world_points_to_utm(points_xyz, geo: dict | None):
    import numpy as np

    if not geo or _utm_epsg(str(geo.get("utm_zone", ""))) is None:
        return points_xyz

    rotation = np.array(geo["rotation"], dtype=np.float64)
    translation = np.array(geo["translation"], dtype=np.float64)
    origin = np.array([geo["utm_origin"][0], geo["utm_origin"][1], 0.0], dtype=np.float64)
    transformed = float(geo["scale"]) * (points_xyz @ rotation.T) + translation + origin
    return transformed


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
    if geo_transform is not None and geo_transform != "":
        geo = _parse_geo_transform(geo_transform)
        if _utm_epsg(geo["utm_zone"]) is not None:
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
    no CRS) rather than None so those consumers render in the local frame. A
    damaged transform raises instead: it must never pass for "no transform".
    """
    if rec.geo_transform:
        return _parse_geo_transform(rec.geo_transform)
    if rec.colmap_dir:
        return _extract_geo_transform(Path(rec.colmap_dir)) or _LOCAL_FRAME_GEO
    return _LOCAL_FRAME_GEO
