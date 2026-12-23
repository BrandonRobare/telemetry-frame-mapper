"""Statistically clean up a 3DGS PLY file: remove low-opacity gaussians, huge-scale
floaters, and statistical outliers.

The statistical outlier filter finds exact nearest neighbours with OpenCV's k-d
tree, at every cloud size.

Public API
----------
cleanup_cloud(cloud, **kwargs) -> (cleaned_cloud, stats)
cleanup_ply_file(src_path, dst_path, **kwargs) -> (stats, n_before, n_after)
"""
from __future__ import annotations

import json
import logging
from pathlib import Path

import numpy as np
from shapely.geometry import Point, shape

from .ply_io import GaussianCloud, read_3dgs_ply, write_3dgs_ply

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# defaults — kept conservative so the cleanup pass removes only obvious floaters
# ---------------------------------------------------------------------------
_DEFAULT_OPACITY_KEEP_RATIO = 0.95  # drop bottom 5 % by raw logit
_DEFAULT_SCALE_STD_THRESHOLD = 5.0  # > 5 sigma on log-scale magnitude = floater
_DEFAULT_OUTLIER_K = 20            # k for k-NN distance
_DEFAULT_OUTLIER_STD_THRESHOLD = 4.0  # mean + 4 * std of k-NN distances

_FLANN_KDTREE_SINGLE = 4  # cv2.flann does not export its algorithm ids
_MAX_COORDINATE = 1e18  # squared distances beyond this overflow float32
_KNN_BLOCK_VALUES = 4_000_000  # neighbour distances held at once


def cleanup_cloud(
    cloud: GaussianCloud,
    *,
    opacity_keep_ratio: float = _DEFAULT_OPACITY_KEEP_RATIO,
    scale_std_threshold: float = _DEFAULT_SCALE_STD_THRESHOLD,
    outlier_k: int = _DEFAULT_OUTLIER_K,
    outlier_std_threshold: float = _DEFAULT_OUTLIER_STD_THRESHOLD,
    target_area_geojson: str | None = None,
    geo_transform: str | dict | None = None,
) -> tuple[GaussianCloud, dict]:
    """Apply low-opacity, floater, and outlier filters; return (result, stats).

    An optional lon/lat *target_area_geojson* crop runs first and needs the
    reconstruction's solved *geo_transform*; without one it raises
    ``NotGeoreferencedError``. The other filters are applied in order:
    1. Low-opacity removal: keep the top *opacity_keep_ratio* fraction by raw logit.
    2. Huge-scale floater removal: drop gaussians whose log-scale magnitude
       (L2 norm of the three scale components) exceeds
       mean + *scale_std_threshold* standard deviations.
    3. Statistical outlier removal: compute the mean distance to the
       *outlier_k* nearest neighbours for each remaining centre.  Drop points
       whose mean distance exceeds mean + *outlier_std_threshold* std deviations.

    Stats dict keys: ``n_before, n_after_opacity, n_after_scale,
    n_after_outlier, opacity_keep, scale_clipped, outlier_clipped``.
    """
    n_before = cloud.means.shape[0]
    stats: dict = {
        "n_before": n_before,
        "opacity_keep": 0,
        "scale_clipped": 0,
        "outlier_clipped": 0,
        "target_area_clipped": 0,
    }

    # ---- 0. optional target-area crop ---------------------------------------
    result = cloud
    if target_area_geojson:
        result, target_clipped = _crop_to_target_area(result, target_area_geojson, geo_transform)
        stats["target_area_clipped"] = target_clipped

    n_current = result.means.shape[0]
    if n_current == 0:
        stats.update({
            "opacity_keep": 0,
            "n_after_opacity": 0,
            "n_after_scale": 0,
            "n_after_outlier": 0,
        })
        return result, stats

    # ---- 1. low opacity -----------------------------------------------------
    keep_opacity = max(1, int(n_current * opacity_keep_ratio))
    order = np.argsort(-result.opacities, kind="stable")[:keep_opacity]
    stats["opacity_keep"] = keep_opacity
    result = _slice_cloud(result, order)

    # ---- 2. huge-scale floaters ---------------------------------------------
    scale_mag = np.linalg.norm(result.scales, axis=1)
    # As with positions below, one unusable value must not decide for every other row.
    usable = scale_mag[np.isfinite(scale_mag)]
    scale_limit = usable.mean() + scale_std_threshold * usable.std() if usable.size else 0.0
    keep_scale = scale_mag <= scale_limit
    if not keep_scale.all():
        result = _slice_cloud(result, np.flatnonzero(keep_scale))
        stats["scale_clipped"] = int((~keep_scale).sum())
    else:
        stats["scale_clipped"] = 0
    stats["n_after_scale"] = result.means.shape[0]

    # ---- 3. statistical outlier removal -------------------------------------
    if result.means.shape[0] > 0 and outlier_k > 0 and outlier_std_threshold > 0:
        mean_knn = _mean_knn_distance(result.means, k=outlier_k)
        # Unusable positions are infinitely far away: drop them without letting them
        # into the statistics, where one would push every other point out.
        finite = mean_knn[np.isfinite(mean_knn)]
        limit = finite.mean() + outlier_std_threshold * finite.std() if finite.size else 0.0
        keep = mean_knn <= limit
        if not keep.all():
            result = _slice_cloud(result, np.flatnonzero(keep))
            stats["outlier_clipped"] = int((~keep).sum())
        else:
            stats["outlier_clipped"] = 0
    else:
        stats["outlier_clipped"] = 0

    stats["n_after_opacity"] = keep_opacity
    stats["n_after_outlier"] = result.means.shape[0]
    return result, stats


def cleanup_ply_file(
    src: Path,
    dst: Path,
    *,
    opacity_keep_ratio: float = _DEFAULT_OPACITY_KEEP_RATIO,
    scale_std_threshold: float = _DEFAULT_SCALE_STD_THRESHOLD,
    outlier_k: int = _DEFAULT_OUTLIER_K,
    outlier_std_threshold: float = _DEFAULT_OUTLIER_STD_THRESHOLD,
    target_area_geojson: str | None = None,
    geo_transform: str | dict | None = None,
) -> tuple[dict, int, int]:
    """Read *src*, apply cleanup filters, write a cleaned PLY to *dst*.

    Returns ``(stats, n_before, n_after)``.  *src* is never modified.
    """
    cloud = read_3dgs_ply(src)
    n_before = cloud.means.shape[0]
    cleaned, stats = cleanup_cloud(
        cloud,
        opacity_keep_ratio=opacity_keep_ratio,
        scale_std_threshold=scale_std_threshold,
        outlier_k=outlier_k,
        outlier_std_threshold=outlier_std_threshold,
        target_area_geojson=target_area_geojson,
        geo_transform=geo_transform,
    )
    write_3dgs_ply(dst, cleaned)
    n_after = cleaned.means.shape[0]
    return stats, n_before, n_after


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _crop_to_target_area(
    cloud: GaussianCloud,
    target_area_geojson: str,
    geo_transform: str | dict | None,
) -> tuple[GaussianCloud, int]:
    """Keep only Gaussian centers whose ground position is inside the target area.

    The target area is lon/lat (WGS84) and the Gaussian centers are in COLMAP's
    local frame, whose axes are arbitrarily rotated and tilted. Both are compared
    in the reconstruction's UTM zone: the centers through the solved
    ``geo_transform``, the polygon through pyproj. A reconstruction that is not
    georeferenced raises ``NotGeoreferencedError``.
    """
    from pyproj import Transformer
    from shapely.ops import transform

    from .reconstruction.georef import _require_geo_transform, _utm_epsg, _world_points_to_utm

    geo = _require_geo_transform(geo_transform, "Cropping a splat to a target area")
    try:
        polygon = shape(json.loads(target_area_geojson))
    except (TypeError, json.JSONDecodeError, ValueError) as exc:
        raise ValueError("Invalid target area geometry") from exc
    if polygon.is_empty:
        raise ValueError("Target area geometry is empty")

    utm_crs = f"EPSG:{_utm_epsg(str(geo['utm_zone']))}"
    to_utm = Transformer.from_crs("EPSG:4326", utm_crs, always_xy=True).transform
    polygon_utm = transform(to_utm, polygon)
    centers_utm = _world_points_to_utm(cloud.means.astype(np.float64), geo)
    mask = np.array(
        [polygon_utm.covers(Point(float(x), float(y))) for x, y in centers_utm[:, :2]],
        dtype=bool,
    )
    kept = int(mask.sum())
    return _slice_cloud(cloud, np.flatnonzero(mask)), int(cloud.means.shape[0] - kept)


def _slice_cloud(cloud: GaussianCloud, indices: np.ndarray) -> GaussianCloud:
    """Return a new GaussianCloud containing only the rows given by *indices*."""
    indices = np.asarray(indices, dtype=np.intp)
    return GaussianCloud(
        means=cloud.means[indices],
        sh0=cloud.sh0[indices],
        shN=cloud.shN[indices],
        opacities=cloud.opacities[indices],
        scales=cloud.scales[indices],
        quats=cloud.quats[indices],
    )


def _mean_knn_distance(points: np.ndarray, k: int = 20) -> np.ndarray:
    """For each row in *points*, return the mean distance to its *k* nearest
    neighbours (excluding itself), or to all others when there are fewer.

    A row whose position is not finite, or is too large to square in float32,
    is nobody's neighbour and gets infinity.
    """
    points = np.asarray(points, dtype=np.float32)
    usable = np.all(np.abs(points) < _MAX_COORDINATE, axis=1)
    means = np.full(points.shape[0], np.inf)
    n = int(usable.sum())
    k = min(k, n - 1)
    if k <= 0:
        means[usable] = 0.0
        return means

    import cv2

    # A stack of coincident points cannot be split by the tree, so every query on it
    # would visit the whole stack. More than k copies means k neighbours at distance
    # zero; the other points never need more than k of them.
    sites, site_of, copies = np.unique(
        points[usable], axis=0, return_inverse=True, return_counts=True
    )
    site_means = np.zeros(len(sites))
    queries = np.flatnonzero(copies <= k)
    features = np.repeat(sites, np.minimum(copies, k), axis=0)

    # With eps=0 the single k-d tree search is exact, unlike FLANN's randomized trees.
    index = cv2.flann.Index()
    index.build(features, {"algorithm": _FLANN_KDTREE_SINGLE})
    block = max(1, _KNN_BLOCK_VALUES // (k + 1))
    for start in range(0, len(queries), block):
        rows = queries[start : start + block]
        _, squared = index.knnSearch(sites[rows], k + 1, params={"checks": -1, "eps": 0.0})
        # The query point itself is among the k + 1 and adds zero to the sum.
        site_means[rows] = np.sqrt(squared, dtype=np.float64).sum(axis=1) / k

    means[usable] = site_means[site_of.reshape(-1)]
    return means
