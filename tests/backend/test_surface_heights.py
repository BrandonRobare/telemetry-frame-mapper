"""Heights read back from synthetic splats of known shape under a known transform."""

from __future__ import annotations

import json
import os

import numpy as np
import pytest

import backend.routers.reconstruction as reconstruction_router
from backend.db.models import Reconstruction
from backend.db.models import Session as SessionModel
from backend.main import app
from backend.services import surface_heights
from backend.services.ply_io import GaussianCloud, write_3dgs_ply
from backend.services.reconstruction.georef import _world_points_to_utm
from backend.services.surface_heights import MAX_QUERY_POINTS, load_surface


def _rotation(yaw: float, pitch: float, roll: float) -> np.ndarray:
    (cy, cp, cr), (sy, sp, sr) = np.cos([yaw, pitch, roll]), np.sin([yaw, pitch, roll])
    return (
        np.array([[cy, -sy, 0], [sy, cy, 0], [0, 0, 1]])
        @ np.array([[cp, 0, sp], [0, 1, 0], [-sp, 0, cp]])
        @ np.array([[1, 0, 0], [0, cr, -sr], [0, sr, cr]])
    )


# Scaled, turned and tilted so far that no scene axis is close to vertical.
ROTATION = _rotation(0.7, -0.5, 2.2)
GEO = {
    "scale": 3.7,
    "rotation": ROTATION.tolist(),
    "translation": [12.0, -8.0, 41.5],
    "utm_zone": "17N",
    "utm_origin": [500000.0, 4000000.0],
}


def to_scene(metres) -> np.ndarray:
    """Independent inverse of the documented transform (metres from the UTM origin)."""
    return (np.asarray(metres, dtype=float) - GEO["translation"]) @ ROTATION / GEO["scale"]


def write_splat(path, metres, *, opacity=4.0, size_m=0.05):
    n = len(metres)
    return write_3dgs_ply(
        path,
        GaussianCloud(
            means=to_scene(metres).astype(np.float32),
            sh0=np.zeros((n, 3), np.float32),
            shN=np.zeros((n, 0, 3), np.float32),
            opacities=np.broadcast_to(np.float32(opacity), n).astype(np.float32),
            scales=np.full((n, 3), np.log(size_m / GEO["scale"]), np.float32),
            quats=np.tile(np.array([1, 0, 0, 0], np.float32), (n, 1)),
        ),
    )


def ground(height, *, density=60, half=10.0, seed=1) -> np.ndarray:
    """Gaussians scattered over a square, at ``height(east, north)``."""
    rng = np.random.default_rng(seed)
    en = rng.uniform(-half, half, (int(density * (2 * half) ** 2), 2))
    return np.column_stack([en, height(en[:, 0], en[:, 1])])


def heights_at(path, east_north) -> list[float | None]:
    # The height given to a query point must not matter, only its ground position.
    metres = np.column_stack([east_north, np.linspace(-30, 90, len(east_north))])
    return load_surface(path, GEO).heights(to_scene(metres), GEO)


def lattice(half=8.0, step=1.0) -> np.ndarray:
    axis = np.arange(-half, half + step / 2, step)
    return np.array([[e, n] for e in axis for n in axis])


def test_frame_chain_is_scale_rotate_translate_with_height_last():
    metres = np.array([[3.0, -4.0, 17.0], [0.0, 0.0, 0.0]])
    utm = _world_points_to_utm(to_scene(metres), GEO)
    np.testing.assert_allclose(utm, metres + [500000.0, 4000000.0, 0.0], atol=1e-6)
    # Proof the fixture is hard: up is no scene axis.
    assert np.abs(ROTATION[2]).max() < 0.9


@pytest.mark.parametrize(
    ("surface", "tolerance"),
    [
        (lambda e, n: np.full_like(e, 25.0), 0.001),
        (lambda e, n: 25.0 + 0.1 * e - 0.2 * n, 0.12),
    ],
    ids=["flat", "tilted"],
)
def test_known_plane_is_read_back_in_metres(tmp_path, surface, tolerance):
    path = write_splat(tmp_path / "s.ply", ground(surface))
    points = lattice()
    measured = np.array(heights_at(path, points), dtype=float)
    error = measured - surface(points[:, 0], points[:, 1])
    assert np.abs(error).max() < tolerance
    assert abs(error.mean()) < 0.01


def test_box_volume_matches_its_dimensions(tmp_path):
    # A 6 x 4 x 2 m box (48 m3) standing on flat ground at 10 m.
    def surface(e, n):
        return np.where((np.abs(e) < 3) & (np.abs(n) < 2), 12.0, 10.0)

    path = write_splat(tmp_path / "s.ply", ground(surface))
    step = 0.25
    axis = np.arange(-6 + step / 2, 6, step)
    cells = np.array([[e, n] for e in axis for n in axis])
    heights = np.array(heights_at(path, cells), dtype=float)
    assert not np.isnan(heights).any()
    assert ((heights - 10.0) * step**2).sum() == pytest.approx(48.0, rel=0.05)


def test_holes_and_points_off_the_edge_are_null(tmp_path):
    cloud = ground(lambda e, n: np.full_like(e, 5.0))
    cloud = cloud[np.hypot(cloud[:, 0], cloud[:, 1]) > 3]
    path = write_splat(tmp_path / "s.ply", cloud)
    assert heights_at(
        path, [[0, 0], [1.5, 0], [10.3, 0], [0, -10.3], [500, 0], [-500, 7], [1e7, 1e7]]
    ) == [None] * 7
    assert heights_at(path, [[6, 6]]) == [pytest.approx(5.0, abs=0.001)]


def test_sparse_neighbours_are_not_enough(tmp_path):
    path = write_splat(tmp_path / "s.ply", np.array(
        [[0, 0.5, 1], [0.5, -0.5, 1], [-0.5, -0.5, 1], [40, 40, 1]], dtype=float
    ))
    assert heights_at(path, [[0, 0]]) == [None]


def test_floaters_faint_and_huge_gaussians_do_not_move_the_surface(tmp_path):
    base = ground(lambda e, n: np.full_like(e, 10.0))
    rng = np.random.default_rng(3)
    floaters = np.column_stack([rng.uniform(-10, 10, (400, 2)), rng.uniform(13, 30, 400)])
    haze = ground(lambda e, n: np.full_like(e, 18.0), seed=4)
    opacity = np.concatenate([np.full(len(base) + len(floaters), 4.0), np.full(len(haze), -2.0)])
    path = write_splat(
        tmp_path / "s.ply", np.concatenate([base, floaters, haze]), opacity=opacity
    )
    assert np.allclose(np.array(heights_at(path, lattice()), dtype=float), 10.0, atol=0.001)

    smears = write_splat(tmp_path / "huge.ply", base, size_m=5.0)
    with pytest.raises(surface_heights.SurfaceUnavailableError):
        load_surface(smears, GEO)


def test_a_roof_hides_the_floor_under_it(tmp_path):
    floor = ground(lambda e, n: np.full_like(e, 10.0))
    roof = ground(lambda e, n: np.full_like(e, 13.0), half=5.0, seed=2)
    path = write_splat(tmp_path / "s.ply", np.concatenate([floor, roof]))
    assert heights_at(path, [[0, 0], [8, 8]]) == [
        pytest.approx(13.0, abs=0.001), pytest.approx(10.0, abs=0.001)
    ]


def test_surface_is_cached_until_the_file_or_transform_changes(tmp_path):
    path = write_splat(tmp_path / "s.ply", ground(lambda e, n: np.full_like(e, 5.0)))
    first = load_surface(path, GEO)
    assert load_surface(path, GEO) is first
    raised = {**GEO, "translation": [12.0, -8.0, 51.5]}
    assert load_surface(path, raised).median_height_m == pytest.approx(15.0, abs=0.001)

    write_splat(path, ground(lambda e, n: np.full_like(e, 7.0)))  # same size on disk
    stat = path.stat()
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))
    assert load_surface(path, GEO).median_height_m == pytest.approx(7.0, abs=0.001)


def test_large_splats_are_strided_and_crowded_cells_thinned(tmp_path, monkeypatch):
    cloud = ground(lambda e, n: np.full_like(e, 5.0), density=2000, half=2.0)
    path = write_splat(tmp_path / "s.ply", cloud)
    surface = load_surface(path, GEO)
    assert np.unique(surface.keys, return_counts=True)[1].max() <= surface_heights._MAX_PER_CELL
    assert surface.heights(to_scene([[0, 0, 0]]), GEO) == [pytest.approx(5.0, abs=0.001)]

    monkeypatch.setattr(surface_heights, "MAX_GAUSSIANS", 1000)
    monkeypatch.setattr(surface_heights, "_READ_ROWS", 777)
    centres = surface_heights._read_usable_centres(path, GEO["scale"])
    assert 0 < len(centres) <= 1100


@pytest.mark.parametrize("damage", ["truncated", "ascii", "layout"])
def test_unreadable_splats_raise(tmp_path, damage):
    path = write_splat(tmp_path / "s.ply", ground(lambda e, n: np.full_like(e, 5.0)))
    data = path.read_bytes()
    path.write_bytes({
        "truncated": data[:-5000],
        "ascii": data.replace(b"binary_little_endian", b"ascii"),
        "layout": data.replace(b"property float nx", b"property uchar nx"),
    }[damage])
    with pytest.raises(RuntimeError, match="Splat PLY"):
        load_surface(path, GEO)


# ---- Line of sight ----


def slope(e, n):
    return 25.0 + 0.1 * e - 0.05 * n


def box_site(*, density=100, noise=0.0, half=12.0) -> np.ndarray:
    """A 6 x 4 m box with walls and a level top at 28.5 m on a slope with a 2 m hole."""
    rng = np.random.default_rng(3)
    site = ground(slope, density=density, half=half, seed=4)
    e, n = site[:, 0], site[:, 1]
    site = site[~((np.abs(e) < 3) & (np.abs(n) < 2)) & (np.hypot(e + 7, n + 7) > 2)]
    count = density * 24
    parts = [site, np.column_stack([
        rng.uniform(-3, 3, count), rng.uniform(-2, 2, count), np.full(count, 28.5)
    ])]
    for axis, (reach, offset) in ((0, (3, 2)), (1, (2, 3))):
        for side in (-offset, offset):
            wall = np.empty((density * 2 * reach * 4, 3))
            wall[:, axis] = rng.uniform(-reach, reach, len(wall))
            wall[:, 1 - axis] = side
            wall[:, 2] = rng.uniform(24.5, 28.5, len(wall))
            parts.append(wall[wall[:, 2] > slope(wall[:, 0], wall[:, 1])])
    cloud = np.concatenate(parts)
    return cloud + rng.normal(0, noise, cloud.shape)


def pick(path, target, down_deg, azimuth_deg=35.0, away=60.0):
    """Metres of the point picked by looking through *target* from *away* metres."""
    down, azimuth = np.radians([down_deg, azimuth_deg])
    towards = np.array([
        np.cos(down) * np.cos(azimuth), np.cos(down) * np.sin(azimuth), -np.sin(down)
    ])
    origin = np.asarray(target, dtype=float) - away * towards
    scene = to_scene([origin, origin + towards])
    point = load_surface(path, GEO).first_hit(scene[0], scene[1] - scene[0], GEO)
    return None if point is None else _world_points_to_utm(
        np.array([point]), {**GEO, "utm_origin": [0.0, 0.0]}
    )[0]


def pick_error(path, target, *view) -> float:
    return float(np.linalg.norm(pick(path, target, *view) - target))


@pytest.mark.parametrize("down", [90, 60, 30])
def test_clicks_land_on_slopes_and_the_box_top(tmp_path, down):
    path = write_splat(tmp_path / "s.ply", box_site())
    for e, n in [(-6, -2), (-5, 8), (9, -8), (0, -5)]:
        assert pick_error(path, [e, n, slope(e, n)], down) < 0.01
    # Up to 10 cm from the edges, where the ground behind is metres away.
    for e, n in [(0, 0), (2.9, 0), (-2.9, 0.5), (1, 1.9), (2.8, 1.8), (-2.8, -1.8)]:
        assert pick_error(path, [e, n, 28.5], down) < 0.25


def test_clicks_land_on_walls_from_any_side(tmp_path):
    path = write_splat(tmp_path / "s.ply", box_site())
    for height in (26, 27, 28.2):
        for target, azimuth in [([-3, 0.5], 0), ([3, 0.5], 180), ([1, -2], 90), ([1, 2], 270)]:
            for turn in (-40, 0, 40):
                assert pick_error(path, [*target, height], 30, azimuth + turn) < 0.1


@pytest.mark.parametrize(("density", "tolerance"), [(100, 0.1), (15, 0.3), (5, 0.5)])
def test_noisy_and_sparse_surfaces_keep_a_bounded_error(tmp_path, density, tolerance):
    path = write_splat(tmp_path / "s.ply", box_site(density=density, noise=0.03))
    rng = np.random.default_rng(8)
    targets = [[e, -n, slope(e, -n)] for e, n in rng.uniform(4, 10, (20, 2))]
    targets += [[e, n, 28.5] for e, n in rng.uniform(-1, 1, (20, 2))]
    errors = [pick_error(path, target, down) for target in targets for down in (90, 30)]
    assert np.median(errors) < tolerance / 2
    assert np.quantile(errors, 0.95) < tolerance


def test_clicks_pass_over_floaters_and_faint_gaussians(tmp_path):
    rng = np.random.default_rng(6)
    floaters = np.column_stack([rng.uniform(-12, 12, (60, 2)), rng.uniform(31, 40, 60)])
    haze = np.column_stack([rng.uniform(-12, 12, (5000, 2)), rng.uniform(29, 34, 5000)])
    site = box_site()
    opacity = np.concatenate([np.full(len(site) + 60, 4.0), np.full(5000, -2.5)])
    path = write_splat(
        tmp_path / "s.ply", np.concatenate([site, floaters, haze]), opacity=opacity
    )
    for floater in floaters:
        # Aim straight through each floater at the ground or the box under it.
        e, n = floater[:2]
        on_box = abs(e) < 3 and abs(n) < 2
        near_edge = abs(e) < 3.5 and abs(n) < 2.5 and not (abs(e) < 2.5 and abs(n) < 1.5)
        if near_edge or np.hypot(e + 7, n + 7) < 3 or max(abs(e), abs(n)) > 11:
            continue
        assert pick_error(path, [e, n, 28.5 if on_box else slope(e, n)], 90) < 0.05


def test_no_point_in_a_hole_beside_the_site_or_behind_the_camera(tmp_path):
    path = write_splat(tmp_path / "s.ply", box_site())
    hole = [-7, -7, slope(-7, -7)]
    assert pick(path, hole, 90) is None
    assert pick(path, hole, 30) is None
    assert pick(path, [20, 0, 25], 90) is None
    assert pick(path, [6, 4, 45], -30) is None
    # The box is behind a camera that looks away from it.
    assert pick(path, [0, 0, 100], -90) is None


def test_the_ground_under_an_overhang_is_reached_from_the_side(tmp_path):
    floor = ground(lambda e, n: np.full_like(e, 10.0))
    canopy = ground(lambda e, n: np.full_like(e, 16.0), half=3.0, seed=2)
    path = write_splat(tmp_path / "s.ply", np.concatenate([floor, canopy]))
    assert pick_error(path, [0, 0, 10], 30) < 0.01
    assert pick_error(path, [0, 0, 16], 90) < 0.01


def test_straight_down_agrees_with_the_heights_profile_and_volume_use(tmp_path):
    path = write_splat(tmp_path / "s.ply", ground(slope, density=100))
    points = lattice(half=6.0, step=3.0)
    heights = heights_at(path, points)
    for (e, n), height in zip(points, heights, strict=True):
        assert pick(path, [e, n, 25], 90)[2] == pytest.approx(height, abs=0.03)


# ---- Route ----


@pytest.fixture
def make_reconstruction(tmp_path, monkeypatch):
    exports = tmp_path / "exports"
    exports.mkdir()
    monkeypatch.setattr(
        reconstruction_router,
        "get_config",
        lambda: type("Cfg", (), {"exports_dir": str(exports)})(),
    )

    def make(*, geo=GEO, splat=True, status="complete"):
        path = exports / "splat.ply"
        if splat:
            write_splat(path, ground(lambda e, n: 25.0 + 0.1 * e))
        db = app.state.test_db_session
        session = SessionModel(name="S", folder_path=str(tmp_path))
        db.add(session)
        db.commit()
        rec = Reconstruction(
            session_id=session.id,
            status=status,
            splat_path=str(path) if splat is not None else None,
            geo_transform=json.dumps(geo) if geo else None,
        )
        db.add(rec)
        db.commit()
        return rec.id, path

    return make


def _query(client, rec_id, points):
    return client.post(f"/reconstruction/{rec_id}/surface-heights", json={"points": points})


def test_route_returns_metres_in_order_and_null_for_gaps(client, make_reconstruction):
    rec_id, _ = make_reconstruction()
    points = to_scene([[5, 0, 99], [100, 0, 0], [-5, 2, -40]]).tolist()
    response = _query(client, rec_id, points)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["heights_m"] == [
        pytest.approx(25.5, abs=0.08), None, pytest.approx(24.5, abs=0.08)
    ]
    assert body["median_height_m"] == pytest.approx(25.0, abs=0.05)
    assert _query(client, rec_id, []).json()["heights_m"] == []


@pytest.mark.parametrize("geo", [None, {**GEO, "utm_zone": "unknown"}])
def test_route_refuses_a_reconstruction_without_a_geo_transform(client, make_reconstruction, geo):
    rec_id, _ = make_reconstruction(geo=geo)
    response = _query(client, rec_id, [[0, 0, 0]])
    assert response.status_code == 422
    assert "georeferenced" in response.json()["detail"]


def test_route_bounds_its_input(client, make_reconstruction):
    rec_id, _ = make_reconstruction()
    assert _query(client, rec_id, [[0, 0, 0]] * (MAX_QUERY_POINTS + 1)).status_code == 422
    assert _query(client, rec_id, [[1e300, 0, 0]]).status_code == 422
    assert _query(client, rec_id, [[0, 0]]).status_code == 422


def _look(client, rec_id, origin, direction):
    return client.post(
        f"/reconstruction/{rec_id}/surface-point", json={"origin": origin, "direction": direction}
    )


def test_point_route_returns_the_scene_point_or_null(client, make_reconstruction):
    rec_id, _ = make_reconstruction()
    above, below = to_scene([[5, 0, 80], [5, 0, 20]])
    response = _look(client, rec_id, above.tolist(), (below - above).tolist())
    assert response.status_code == 200, response.text
    np.testing.assert_allclose(response.json()["point"], to_scene([5, 0, 25.5]), atol=0.01)

    response = _look(client, rec_id, above.tolist(), (above - below).tolist())
    assert (response.status_code, response.json()) == (200, {"point": None})
    assert _look(client, rec_id, [0, 0, 0], [0, 0, 0]).status_code == 422
    assert _look(client, 999_999, [0, 0, 0], [0, 0, 1]).status_code == 404
    local = make_reconstruction(geo=None)[0]
    assert _look(client, local, [0, 0, 0], [0, 0, 1]).status_code == 422


def test_route_reports_missing_and_unreadable_splats(client, make_reconstruction):
    assert _query(client, 999_999, []).status_code == 404
    assert _query(client, make_reconstruction(splat=None)[0], []).status_code == 404
    assert _query(client, make_reconstruction(splat=False)[0], []).status_code == 404
    assert _query(client, make_reconstruction(status="running_gsplat")[0], []).status_code == 422

    rec_id, path = make_reconstruction()
    write_splat(path, ground(lambda e, n: np.full_like(e, 5.0)), opacity=-5.0)
    response = _query(client, rec_id, [])
    assert response.status_code == 422
    assert "no solid Gaussians" in response.json()["detail"]

    path.write_bytes(b"not a ply")
    response = _query(client, rec_id, [])
    assert response.status_code == 422
    assert str(path) not in response.text and "error id" in response.json()["detail"]
