"""In-process COLMAP-world -> UTM georeferencing solve (issue #496).

COLMAP reconstructs in an arbitrary local frame with arbitrary scale. To place
the model on the map we fit a similarity transform (scale + rotation +
translation) from each registered camera centre to the frame's GPS position in
UTM. This is a classic Umeyama least-squares fit — no COLMAP binary, no torch,
version-independent, and testable in isolation (only numpy + pyproj + the
pure-numpy :mod:`colmap_io` reader are imported).

The resulting ``geo_transform.json`` matches the schema
``reconstruction._world_points_to_utm`` consumes: a UTM point is
``scale * (R @ p_world) + translation + [utm_origin_e, utm_origin_n, 0]``.

Altitude note: DJI frames store *relative* altitude (above take-off), so the
solved Z origin is take-off level rather than MSL. Umeyama absorbs that constant
offset into the translation; horizontal placement and metric scale are correct.
A run that merges flights has one such offset per flight, which would tilt the fit,
so the heights are first brought to the take-off level of one of them (#1207).
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pyproj

from backend.services import colmap_io
from backend.services.geometry import utm_crs_for

# Reject a fit whose source camera centres do not span a plane: a single
# straight flight line (rank-1 spread) cannot constrain roll about the track.
# Fixed ratio on the 2nd singular value — revisit only if real flights
# with genuine 2D extent get wrongly rejected.
_MIN_COLLINEARITY_RATIO = 1e-3
_MIN_CORRESPONDENCES = 3
_TRIM_SIGMA = 3.0
# How far a photo's GPS can be off. Cameras spread less than this to the side of the flight
# line say nothing about roll: noise would choose it.
GPS_ERROR_M = 3.0
NOT_LEVELLED = (
    "No session of this merge is wide enough to compare the take-off heights, so the scene may be "
    "tilted. Heights and volumes may be wrong."
)


class GeoreferencingError(ValueError):
    """The scene cannot be placed on the map; the message says why."""


def umeyama(src: np.ndarray, dst: np.ndarray) -> tuple[float, np.ndarray, np.ndarray] | None:
    """Fit ``dst ~= scale * R @ src + t`` (Umeyama 1991, with scale).

    Returns ``(scale, R, t)`` or ``None`` when the source points are degenerate
    (fewer than 3 points, near-zero spread, or near-collinear).
    """
    src = np.asarray(src, dtype=np.float64)
    dst = np.asarray(dst, dtype=np.float64)
    n = src.shape[0]
    if n < _MIN_CORRESPONDENCES or dst.shape[0] != n:
        return None

    mu_src = src.mean(axis=0)
    mu_dst = dst.mean(axis=0)
    src_c = src - mu_src
    dst_c = dst - mu_dst

    var_src = float((src_c**2).sum() / n)
    if var_src < 1e-12:
        return None  # all cameras at the same point

    singular = np.linalg.svd(src_c, compute_uv=False)
    if singular[0] <= 0.0 or singular[1] / singular[0] < _MIN_COLLINEARITY_RATIO:
        return None  # collinear: no 2D spread to constrain the rotation

    cov = (dst_c.T @ src_c) / n
    u, d, vt = np.linalg.svd(cov)
    s = np.eye(3)
    if np.linalg.det(u) * np.linalg.det(vt) < 0:
        s[2, 2] = -1.0
    rotation = u @ s @ vt
    scale = float((d * np.diag(s)).sum() / var_src)
    translation = mu_dst - scale * (rotation @ mu_src)
    return scale, rotation, translation


def _solve_with_trim(
    src: np.ndarray, dst: np.ndarray
) -> tuple[tuple[float, np.ndarray, np.ndarray], int] | None:
    """Umeyama with one robustness pass and its applied trim count."""
    solution = umeyama(src, dst)
    if solution is None:
        return None
    scale, rotation, translation = solution
    predicted = scale * (src @ rotation.T) + translation
    residual = np.linalg.norm(dst - predicted, axis=1)
    sigma = float(residual.std())
    if sigma <= 0.0:
        return solution, 0
    keep = np.abs(residual - np.median(residual)) <= _TRIM_SIGMA * sigma
    # Single trim pass — full RANSAC if flight GPS proves noisier than this.
    if keep.all() or keep.sum() < 4:
        return solution, 0
    retried = umeyama(src[keep], dst[keep])
    if retried is None:
        return solution, 0
    return retried, int((~keep).sum())


def _sideways_spread_m(centres: np.ndarray, scale: float) -> float:
    """How far the cameras spread (standard deviation) across the direction they spread most."""
    singular = np.linalg.svd(centres - centres.mean(axis=0), compute_uv=False)
    return float(scale * singular[1] / np.sqrt(len(centres)))


def _level_heights(centres: np.ndarray, dst: np.ndarray, sessions: np.ndarray) -> dict[int, float]:
    """Move the heights in ``dst`` to the level of one session; return each session's move.

    Every flight counts from its own take-off. The largest session that is wide enough to say
    how high the others are sets the level, and its move is 0. Without one, nothing is moved.
    """
    ids, counts = np.unique(sessions, return_counts=True)
    for level in ids[np.argsort(-counts, kind="stable")]:
        own = sessions == level
        solved = _solve_with_trim(centres[own], dst[own])
        if solved is None:
            continue
        (scale, rotation, translation), _ = solved
        if _sideways_spread_m(centres[own], scale) < GPS_ERROR_M:
            continue
        height = scale * (centres @ rotation[2]) + translation[2]
        moves = {int(level): 0.0}
        for sid in ids[ids != level]:
            photos = sessions == sid
            moves[int(sid)] = float(np.median(height[photos] - dst[photos, 2]))
            dst[photos, 2] += moves[int(sid)]
        return moves
    return {}


def _utm_zone_str(lon: float, lat: float) -> tuple[str, pyproj.Transformer]:
    """Return the UTM zone label (e.g. "17N") and a WGS84->UTM transformer."""
    crs = utm_crs_for(lon, lat)
    return crs.utm_zone, pyproj.Transformer.from_crs("EPSG:4326", crs, always_xy=True)


def _correspondences(
    sparse_dir: Path, images: list
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Build (camera_centres, gps_lonlatalt, session_ids) for registered, GPS-tagged frames."""
    gps = {
        name: ((img.longitude, img.latitude, img.altitude_m), img.session_id)
        for name, img in colmap_io.images_by_workspace_name(images).items()
        if img.latitude is not None and img.longitude is not None and img.altitude_m is not None
    }
    if not gps:
        placed = any(img.latitude is not None and img.longitude is not None for img in images)
        raise GeoreferencingError(
            "the photos have GPS positions but no heights" if placed
            else "the photos have no GPS positions"
        )
    try:
        model = colmap_io.read_model(sparse_dir)
    except (RuntimeError, OSError, ValueError) as exc:
        raise GeoreferencingError(f"the camera positions could not be read: {exc}") from exc

    centres: list[np.ndarray] = []
    lonlatalt: list[tuple[float, float, float]] = []
    sessions: list[int] = []
    for image in model.images:
        if image.name not in gps:
            continue
        coords, session_id = gps[image.name]
        centres.append(colmap_io.camera_center(image))
        lonlatalt.append(coords)
        sessions.append(session_id)
    if len(centres) < _MIN_CORRESPONDENCES:
        raise GeoreferencingError(
            f"{len(centres)} of the placed photos have both a GPS position and a height, and at "
            f"least {_MIN_CORRESPONDENCES} are needed"
        )
    return (
        np.array(centres, dtype=np.float64),
        np.array(lonlatalt, dtype=np.float64),
        np.array(sessions),
    )


def compute_geo_transform(colmap_dir: Path, sparse_dir: Path, images: list) -> dict:
    """Solve COLMAP-world -> UTM and write ``geo_transform.json``.

    ``images`` are the DB ``Image`` rows for the reconstruction (need
    ``session_id``, ``filename``, ``latitude``, ``longitude``, ``altitude_m``);
    model images are matched to them by workspace name. Returns the
    transform dict and writes the file. Raises GeoreferencingError, without writing,
    if the scene cannot be placed. A ``warning`` in the dict says why its tilt is unreliable.
    """
    centres, lonlatalt, sessions = _correspondences(sparse_dir, images)

    mean_lon = float(lonlatalt[:, 0].mean())
    mean_lat = float(lonlatalt[:, 1].mean())
    utm_zone, transformer = _utm_zone_str(mean_lon, mean_lat)
    easting, northing = transformer.transform(lonlatalt[:, 0], lonlatalt[:, 1])
    origin_e = float(np.mean(easting))
    origin_n = float(np.mean(northing))
    dst = np.column_stack([easting - origin_e, northing - origin_n, lonlatalt[:, 2]])

    merged = len(set(sessions.tolist())) > 1
    moves = _level_heights(centres, dst, sessions) if merged else {}
    solved = _solve_with_trim(centres, dst)
    if solved is None:
        raise GeoreferencingError("the placed photos lie on one straight line")
    solution, trimmed_point_count = solved
    scale, rotation, translation = solution
    predicted = scale * (centres @ rotation.T) + translation
    rmse_m = float(np.sqrt(np.mean(np.sum((dst - predicted) ** 2, axis=1))))

    geo = {
        "scale": scale,
        "rotation": rotation.tolist(),
        "translation": translation.tolist(),
        "utm_zone": utm_zone,
        "utm_origin": [origin_e, origin_n],
        "rmse_m": rmse_m,
        "trimmed_point_count": trimmed_point_count,
    }
    if moves:
        geo["height_moves_m"] = moves
    elif merged:
        geo["warning"] = NOT_LEVELLED
    spread_m = _sideways_spread_m(centres, scale)
    if spread_m < GPS_ERROR_M and "warning" not in geo:
        geo["warning"] = (
            f"The photos spread only {spread_m:.1f} m to the side of the flight line, less than "
            f"GPS can be off ({GPS_ERROR_M:.0f} m), so the scene may be tilted. Heights, volumes "
            "and positions beside the line may be wrong."
        )
    (colmap_dir / "geo_transform.json").write_text(json.dumps(geo, indent=2), encoding="utf-8")
    return geo
