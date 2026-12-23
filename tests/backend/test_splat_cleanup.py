"""Tests for splat_cleanup — statistical outlier, opacity, and floater removal."""
from __future__ import annotations

import json
import math

import numpy as np
import pytest
from pyproj import Transformer

from backend.services.ply_io import GaussianCloud, write_3dgs_ply
from backend.services.reconstruction.georef import NotGeoreferencedError
from backend.services.splat_cleanup import (
    _mean_knn_distance,
    cleanup_cloud,
    cleanup_ply_file,
)


def _make_cloud(n: int, seed: int = 0) -> GaussianCloud:
    rng = np.random.default_rng(seed)
    return GaussianCloud(
        means=rng.normal(scale=2.0, size=(n, 3)).astype(np.float32),
        sh0=rng.normal(size=(n, 3)).astype(np.float32),
        shN=rng.normal(size=(n, 0, 3)).astype(np.float32),
        opacities=rng.normal(size=(n,)).astype(np.float32),
        scales=rng.normal(scale=0.5, size=(n, 3)).astype(np.float32),
        quats=rng.normal(size=(n, 4)).astype(np.float32),
    )


# ---------------------------------------------------------------------------
# cleanup_cloud — synthetic unit tests
# ---------------------------------------------------------------------------


def test_cleanup_preserves_cloud_structure():
    """Basic round-trip: a tight cluster stays intact."""
    cloud = _make_cloud(100, seed=1)
    cleaned, stats = cleanup_cloud(
        cloud,
        opacity_keep_ratio=0.8,
        scale_std_threshold=5.0,
        outlier_k=20,
        outlier_std_threshold=4.0,
    )
    assert 0 < cleaned.means.shape[0] <= 100
    assert cleaned.means.shape[1] == 3
    assert cleaned.sh0.shape[1] == 3
    assert cleaned.scales.shape[1] == 3
    assert cleaned.quats.shape[1] == 4
    assert stats["n_before"] == 100
    assert stats["n_after_outlier"] == cleaned.means.shape[0]


def test_low_opacity_points_removed():
    """Points with very low opacity logit should be dropped."""
    n = 100
    cloud = _make_cloud(n, seed=2)
    # Force bottom 20% to have very negative opacities.
    cloud.opacities[:20] = -10.0
    cloud.opacities[20:] = np.linspace(0, 5, n - 20).astype(np.float32)
    # Tag means to know which rows survive.
    cloud.means = np.column_stack(
        [
            np.arange(n, dtype=np.float32),
            np.zeros(n, dtype=np.float32),
            np.zeros(n, dtype=np.float32),
        ]
    )

    cleaned, stats = cleanup_cloud(cloud, opacity_keep_ratio=0.7)
    # With keep ratio 0.7 and 100 points, we keep ~70.  The 20 low-opacity
    # points should all be below the cutoff.
    assert stats["opacity_keep"] <= 70
    # And none of the first 20 rows (indices 0..19) should survive.
    surviving_ids = cleaned.means[:, 0].astype(int)
    assert not any(sid < 20 for sid in surviving_ids)


def test_huge_scale_floaters_removed():
    """Gaussians with abnormally large log-scales should be dropped."""
    cloud = _make_cloud(100, seed=3)
    # Give 5 gaussians enormous scale; the rest stay normal.
    # Tag them with a unique means value so we can verify removal.
    for i in range(5):
        cloud.scales[i] = np.array([200.0, 200.0, 200.0], dtype=np.float32)
        cloud.means[i] = np.array([-9999.0, -9999.0, -9999.0], dtype=np.float32)

    cleaned, stats = cleanup_cloud(
        cloud, opacity_keep_ratio=1.0, scale_std_threshold=3.0,
        outlier_k=0,  # skip outlier step so we isolate scale filtering
    )
    assert stats["scale_clipped"] >= 5
    # None of the tagged points should survive.
    tagged_mask = (
        (cleaned.means[:, 0] == -9999.0)
        & (cleaned.means[:, 1] == -9999.0)
        & (cleaned.means[:, 2] == -9999.0)
    )
    assert not tagged_mask.any()


def test_statistical_outliers_removed():
    """A lone point far from a tight cluster should be removed."""
    # 99 points in a tight cluster at origin, 1 outlier far away.
    cluster = np.random.default_rng(4).normal(scale=0.5, size=(99, 3)).astype(np.float32)
    outlier = np.array([[50.0, 50.0, 50.0]], dtype=np.float32)
    means = np.vstack([cluster, outlier])

    cloud = GaussianCloud(
        means=means,
        sh0=np.zeros((100, 3), dtype=np.float32),
        shN=np.zeros((100, 0, 3), dtype=np.float32),
        opacities=np.ones(100, dtype=np.float32),
        scales=np.zeros((100, 3), dtype=np.float32),
        quats=np.zeros((100, 4), dtype=np.float32),
    )

    cleaned, stats = cleanup_cloud(
        cloud, opacity_keep_ratio=1.0, scale_std_threshold=100.0,
        outlier_k=10, outlier_std_threshold=4.0,
    )
    assert stats["outlier_clipped"] == 1
    assert cleaned.means.shape[0] == 99


def test_no_filters_given_keeps_everything():
    """Passing keep_ratio=1.0 and disabling scale/outlier steps keeps all."""
    cloud = _make_cloud(50, seed=5)
    cleaned, stats = cleanup_cloud(
        cloud, opacity_keep_ratio=1.0, scale_std_threshold=1e9,
        outlier_k=0,
    )
    assert cleaned.means.shape[0] == 50
    assert stats["n_before"] == 50
    assert stats["opacity_keep"] == 50
    assert stats["n_after_outlier"] == 50


# ---------------------------------------------------------------------------
# cleanup_ply_file — end-to-end file tests
# ---------------------------------------------------------------------------


def test_cleanup_ply_file_roundtrip(tmp_path):
    """Write a cloud, clean it, verify the output PLY is readable and correct."""
    n = 20
    cloud = _make_cloud(n, seed=6)
    # Mix of opacities: some low, some high.
    cloud.opacities[:5] = -5.0
    cloud.opacities[5:] = np.arange(5, 20).astype(np.float32)
    cloud.means = np.column_stack(
        [
            np.arange(n, dtype=np.float32),
            np.zeros(n, dtype=np.float32),
            np.zeros(n, dtype=np.float32),
        ]
    )

    src = write_3dgs_ply(tmp_path / "in.ply", cloud)
    dst = tmp_path / "out.ply"

    stats, n_before, n_after = cleanup_ply_file(
        src, dst,
        opacity_keep_ratio=0.5,
        scale_std_threshold=1e9,
        outlier_k=0,
    )
    assert n_before == n
    assert n_after < n  # dropped low-opacity points
    assert dst.exists()
    assert stats["n_before"] == n
    assert stats["n_after_outlier"] == n_after

    # Original file untouched.
    from backend.services.ply_io import read_3dgs_ply
    original = read_3dgs_ply(src)
    assert original.means.shape[0] == n

    # Cleaned file readable.
    cleaned = read_3dgs_ply(dst)
    assert cleaned.means.shape[0] == n_after


def test_cleanup_empty_cloud_survives(tmp_path):
    """Three-point cloud: shouldn't crash even if filters are aggressive."""
    cloud = GaussianCloud(
        means=np.zeros((3, 3), dtype=np.float32),
        sh0=np.zeros((3, 3), dtype=np.float32),
        shN=np.zeros((3, 0, 3), dtype=np.float32),
        opacities=np.array([0.0, 0.0, 0.0], dtype=np.float32),
        scales=np.zeros((3, 3), dtype=np.float32),
        quats=np.zeros((3, 4), dtype=np.float32),
    )
    src = write_3dgs_ply(tmp_path / "in.ply", cloud)
    stats, n_before, n_after = cleanup_ply_file(src, tmp_path / "out.ply")
    assert n_before == 3
    assert n_after >= 1  # keep_ratio default 0.05 → at least 1
    assert stats["n_after_outlier"] == n_after


def test_all_filter_phases_contribute(tmp_path):
    """Ensure all three filter phases can fire on a crafted cloud."""
    n = 200
    rng = np.random.default_rng(7)
    # Tight cluster in the middle.
    means = rng.normal(scale=1.0, size=(n, 3)).astype(np.float32)
    # Inject 5 huge-scale floaters.
    scales = rng.normal(scale=0.3, size=(n, 3)).astype(np.float32)
    scales[:5] = np.array([100.0, 100.0, 100.0], dtype=np.float32)
    # Inject 10 low-opacity points.
    opacities = rng.normal(size=(n,)).astype(np.float32) + 2.0
    opacities[5:15] = -10.0
    # Inject 3 spatial outliers.
    means[15:18] = np.array([200.0, 200.0, 200.0], dtype=np.float32)
    # Inject 2 more that are both low-opacity AND huge-scale to confirm
    # ordering: opacity drops them first, then scale filter sees fewer points.
    opacities[18:20] = -10.0
    scales[18:20] = np.array([100.0, 100.0, 100.0], dtype=np.float32)

    cloud = GaussianCloud(
        means=means,
        sh0=np.zeros((n, 3), dtype=np.float32),
        shN=np.zeros((n, 0, 3), dtype=np.float32),
        opacities=opacities,
        scales=scales,
        quats=np.zeros((n, 4), dtype=np.float32),
    )

    src = write_3dgs_ply(tmp_path / "in.ply", cloud)
    stats, n_before, n_after = cleanup_ply_file(
        src, tmp_path / "out.ply",
        opacity_keep_ratio=0.85,
        scale_std_threshold=4.0,
        outlier_k=10,
        outlier_std_threshold=3.0,
    )
    assert n_before == n
    assert n_after < n
    assert stats["opacity_keep"] < n
    assert stats["scale_clipped"] > 0
    assert stats["outlier_clipped"] > 0

# ---------------------------------------------------------------------------
# target-area crop (#950): lon/lat polygon vs COLMAP-frame Gaussian centres
# ---------------------------------------------------------------------------


def _rotation(yaw_deg: float, tilt_deg: float) -> np.ndarray:
    a, b = math.radians(yaw_deg), math.radians(tilt_deg)
    rz = np.array([[math.cos(a), -math.sin(a), 0.0], [math.sin(a), math.cos(a), 0.0], [0, 0, 1]])
    rx = np.array([[1, 0, 0], [0.0, math.cos(b), -math.sin(b)], [0.0, math.sin(b), math.cos(b)]])
    return rz @ rx


# A solved COLMAP->UTM similarity: yawed, tilted, scaled and translated, in zone 33N.
_GEO = {
    "scale": 2.5,
    "rotation": _rotation(40.0, 15.0).tolist(),
    "translation": [3.0, -7.0, 12.0],
    "utm_zone": "33N",
    "utm_origin": [650123.0, 4649776.0],
}
_UTM_33N = 32633


def _colmap_from_utm_offsets(offsets: np.ndarray) -> np.ndarray:
    """Invert the similarity: which COLMAP point lands at each (dE, dN, z) offset."""
    rotation = np.array(_GEO["rotation"])
    return ((offsets - _GEO["translation"]) / _GEO["scale"]) @ rotation  # R.T applied per row


def _lonlat_polygon_around_utm_box(e0: float, e1: float, n0: float, n1: float) -> str:
    """A GeoJSON lon/lat polygon for an easting/northing box relative to the UTM origin."""
    to_lonlat = Transformer.from_crs(_UTM_33N, 4326, always_xy=True)
    oe, on = _GEO["utm_origin"]
    corners = [(e0, n0), (e1, n0), (e1, n1), (e0, n1), (e0, n0)]
    ring = [list(to_lonlat.transform(oe + de, on + dn)) for de, dn in corners]
    return json.dumps({"type": "Polygon", "coordinates": [ring]})


def _cloud_at(means: np.ndarray) -> GaussianCloud:
    n = means.shape[0]
    return GaussianCloud(
        means=means.astype(np.float32),
        sh0=np.zeros((n, 3), dtype=np.float32),
        shN=np.zeros((n, 0, 3), dtype=np.float32),
        opacities=np.ones(n, dtype=np.float32),
        scales=np.zeros((n, 3), dtype=np.float32),
        quats=np.zeros((n, 4), dtype=np.float32),
    )


def test_target_area_crop_keeps_exactly_the_gaussians_inside_a_lonlat_polygon():
    # A 5x5 grid, 20 m apart on the ground, at varied heights so the tilt matters.
    grid = [(de, dn) for de in (-40, -20, 0, 20, 40) for dn in (-40, -20, 0, 20, 40)]
    offsets = np.array([(de, dn, 5.0 * (i % 7) - 10.0) for i, (de, dn) in enumerate(grid)])
    cloud = _cloud_at(_colmap_from_utm_offsets(offsets))
    # Box from -30..30 m east and -10..50 m north: every grid point is >= 10 m from an edge.
    polygon = _lonlat_polygon_around_utm_box(-30.0, 30.0, -10.0, 50.0)
    inside = [i for i, (de, dn) in enumerate(grid) if -30 < de < 30 and -10 < dn < 50]
    assert len(inside) == 9

    cleaned, stats = cleanup_cloud(
        cloud,
        opacity_keep_ratio=1.0,
        outlier_k=0,
        scale_std_threshold=1e9,
        target_area_geojson=polygon,
        geo_transform=_GEO,
    )

    np.testing.assert_array_equal(cleaned.means, cloud.means[inside])
    assert stats["target_area_clipped"] == len(grid) - len(inside)
    assert stats["n_after_outlier"] == len(inside)


def test_target_area_crop_accepts_the_stored_json_column():
    offsets = np.array([(0.0, 0.0, 0.0), (80.0, 0.0, 0.0)])
    cloud = _cloud_at(_colmap_from_utm_offsets(offsets))
    polygon = _lonlat_polygon_around_utm_box(-30.0, 30.0, -30.0, 30.0)

    cleaned, stats = cleanup_cloud(
        cloud,
        opacity_keep_ratio=1.0,
        outlier_k=0,
        target_area_geojson=polygon,
        geo_transform=json.dumps(_GEO),
    )

    np.testing.assert_array_equal(cleaned.means, cloud.means[:1])
    assert stats["target_area_clipped"] == 1


@pytest.mark.parametrize("geo_transform", [None, {**_GEO, "utm_zone": "unknown"}])
def test_target_area_crop_refuses_a_reconstruction_that_is_not_georeferenced(geo_transform):
    cloud = _cloud_at(np.zeros((3, 3)))
    polygon = _lonlat_polygon_around_utm_box(-30.0, 30.0, -30.0, 30.0)

    with pytest.raises(NotGeoreferencedError, match="not georeferenced"):
        cleanup_cloud(cloud, target_area_geojson=polygon, geo_transform=geo_transform)


def test_cleanup_without_target_area_needs_no_geo_transform():
    cloud = _cloud_at(np.zeros((3, 3)))
    cleaned, stats = cleanup_cloud(cloud, opacity_keep_ratio=1.0, outlier_k=0)
    assert cleaned.means.shape[0] == 3
    assert stats["target_area_clipped"] == 0


# ---------------------------------------------------------------------------
# outlier filter: neighbour index vs an exact pairwise reference (#975)
# ---------------------------------------------------------------------------


def _reference_mean_knn(points: np.ndarray, k: int) -> np.ndarray:
    """Exact pairwise answer in float64, computed in rows to bound memory."""
    points = points.astype(np.float64)
    k = min(k, len(points) - 1)
    result = np.empty(len(points))
    for start in range(0, len(points), 500):
        rows = np.arange(start, min(start + 500, len(points)))
        dists = np.linalg.norm(points[rows, None, :] - points[None, :, :], axis=-1)
        dists[np.arange(len(rows)), rows] = np.inf
        result[rows] = np.partition(dists, k - 1, axis=1)[:, :k].mean(axis=1)
    return result


def _survey_points(n: int, seed: int) -> np.ndarray:
    """A flat dense slab with a tenth of the points scattered around it."""
    rng = np.random.default_rng(seed)
    floaters = n // 10
    return np.vstack(
        [
            rng.normal(size=(n - floaters, 3)) * [50.0, 50.0, 4.0],
            rng.uniform(-120, 120, size=(floaters, 3)),
        ]
    ).astype(np.float32)


def _two_clusters(seed: int) -> np.ndarray:
    """Hard-edged cubes of very different density, plus points stranded between them."""
    rng = np.random.default_rng(seed)
    return np.vstack(
        [
            rng.uniform(0, 1, size=(2500, 3)),
            rng.uniform(100, 140, size=(1000, 3)),
            rng.uniform(1, 100, size=(15, 3)),
        ]
    ).astype(np.float32)


def _long_corridor(seed: int) -> np.ndarray:
    """A 2.5 km strip under 3 m wide with a patch of closely stacked rows at one spot.

    Cells sized from the bounding box are far longer than wide here, so a search
    limited to adjacent cells sees along a row but not the closer rows beside it.
    """
    x = np.random.default_rng(seed).uniform(0, 2560, size=20_000)
    strip = np.column_stack([x, np.zeros_like(x), np.zeros_like(x)])
    strip[:2] = [[0, 0, 0], [2560, 2.56, 2.56]]
    rows, along = np.meshgrid(np.arange(1, 31) * 0.03, 1280 + np.arange(30.0))
    patch = np.column_stack([along.ravel(), rows.ravel(), np.full(rows.size, 1.0)])
    return np.vstack([strip, patch]).astype(np.float32)


_POINT_CLOUDS = {
    "below_3000": _survey_points(2_000, seed=11),
    "above_3000": _survey_points(6_000, seed=12),
    "cluster_edges": _two_clusters(seed=13),
    "long_corridor": _long_corridor(seed=20),
    "far_from_origin": _survey_points(3_500, seed=14) + np.float32(5_000.0),
    "lattice_ties": np.stack(np.meshgrid(*[np.arange(15.0)] * 3), -1).reshape(-1, 3),
    "coplanar": _survey_points(3_500, seed=15) * np.float32([1, 1, 0]),
    # Fewer copies than k, exactly k, k + 1, and far more, beside ordinary points.
    "coincident": np.vstack(
        [
            np.repeat(np.diag(np.float32([3, 6, 9, 12]))[:, :3], [5, 20, 21, 900], axis=0),
            _survey_points(2_500, seed=16),
        ]
    ),
    "all_coincident": np.ones((50, 3), dtype=np.float32),
    "fewer_than_k": _survey_points(12, seed=17),
    "pair": np.float32([[0, 0, 0], [3, 4, 0]]),
}


@pytest.mark.parametrize("name", _POINT_CLOUDS)
def test_outlier_filter_matches_the_exact_reference(name):
    points = _POINT_CLOUDS[name].astype(np.float32)
    reference = _reference_mean_knn(points, 20)

    actual = _mean_knn_distance(points, 20)

    # The index works on squared float32 distances, hence the relative tolerance.
    np.testing.assert_allclose(actual, reference, rtol=1e-6)
    for std_threshold in (1.0, 4.0):
        cleaned, stats = cleanup_cloud(
            _cloud_at(points), opacity_keep_ratio=1.0, outlier_std_threshold=std_threshold
        )
        # Equal distances differ by rounding, so a cloud without spread sits on the threshold.
        limit = reference.mean() + std_threshold * reference.std()
        keep = reference <= limit * (1 + 1e-6)
        np.testing.assert_array_equal(cleaned.means, points[keep])
        assert stats["outlier_clipped"] == int((~keep).sum())


@pytest.mark.parametrize("n", [0, 1])
def test_outlier_filter_keeps_a_cloud_without_neighbours(n):
    cleaned, stats = cleanup_cloud(_cloud_at(np.zeros((n, 3))), opacity_keep_ratio=1.0)
    assert (cleaned.means.shape[0], stats["outlier_clipped"]) == (n, 0)


@pytest.mark.parametrize("k", [1, 3, 500, 10_000])
def test_mean_knn_distance_honours_k_across_query_blocks(monkeypatch, k):
    monkeypatch.setattr("backend.services.splat_cleanup._KNN_BLOCK_VALUES", 700)
    points = _survey_points(600, seed=18)
    np.testing.assert_allclose(
        _mean_knn_distance(points, k), _reference_mean_knn(points, k), rtol=1e-6
    )


@pytest.mark.parametrize("bad", [np.nan, np.inf, -np.inf, 1e30])
def test_outlier_filter_drops_only_the_unusable_positions(bad):
    points = _survey_points(4_000, seed=19)
    good = np.delete(points, [7, 3_100], axis=0)
    points[7] = bad
    points[3_100, 1] = bad
    expected, _ = cleanup_cloud(_cloud_at(good), opacity_keep_ratio=1.0)

    cleaned, stats = cleanup_cloud(_cloud_at(points), opacity_keep_ratio=1.0)

    np.testing.assert_array_equal(cleaned.means, expected.means)
    assert stats["outlier_clipped"] == len(points) - len(expected.means)


def test_outlier_filter_handles_a_cloud_with_no_usable_position():
    cleaned, stats = cleanup_cloud(
        _cloud_at(np.full((5, 3), np.nan)), opacity_keep_ratio=1.0
    )
    assert (cleaned.means.shape[0], stats["outlier_clipped"]) == (0, 5)


@pytest.mark.parametrize("bad", [np.nan, np.inf, -np.inf])
def test_scale_filter_drops_only_the_unusable_scales(bad):
    cloud = _make_cloud(200)
    cloud.scales[7] = bad

    cleaned, stats = cleanup_cloud(cloud, opacity_keep_ratio=1.0, outlier_k=0)

    assert stats["scale_clipped"] == 1
    assert cleaned.means.shape[0] == 199
    assert np.isfinite(cleaned.scales).all()
