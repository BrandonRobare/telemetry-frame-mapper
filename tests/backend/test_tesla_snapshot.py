"""One Dashsplat instant through the static TFM PLY and camera contracts."""

import hashlib
import json
import math
import struct
from dataclasses import asdict, replace

import numpy as np
import pytest

from backend.services import ply_io
from backend.services.tesla.scene import inspect_scene
from backend.services.tesla.snapshot import (
    SnapshotLimits,
    UnsupportedSceneError,
    build_snapshot,
)
from tests.backend.test_tesla_scene import build_scene

pytestmark = pytest.mark.integration


@pytest.fixture
def scene(tmp_path):
    return build_scene(tmp_path)


def _contents(root):
    return {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def _edit_manifest(path, **values):
    obj = json.loads(path.read_text())
    obj.update(values)
    path.write_text(json.dumps(obj))


def _set_field(path, column, value):
    data = bytearray(path.read_bytes())
    offset = data.index(b"end_header\n") + len(b"end_header\n")
    for start in range(offset, len(data), 96):
        struct.pack_into("<f", data, start + column * 4, value)
    path.write_bytes(data)


def test_snapshot_matches_viewer_axes_and_preserves_gaussians(scene, tmp_path):
    before = _contents(scene)
    inv = inspect_scene(scene)
    dest = tmp_path / "out"
    receipt = build_snapshot(inv, 1, dest)
    assert _contents(scene) == before
    assert sorted(p.name for p in dest.iterdir()) == ["receipt.json", "snapshot.ply"]
    assert json.loads((dest / "receipt.json").read_text()) == asdict(receipt)
    assert str(scene) not in (dest / "receipt.json").read_text()
    assert receipt.time_s == 1 and receipt.units == "m"
    assert receipt.input_count == 5 and receipt.count == 4
    assert receipt.excluded_layers == ["mover"]
    assert receipt.missing_ground_atlas
    assert receipt.file == "snapshot.ply"
    path = dest / receipt.file
    data = path.read_bytes()
    assert receipt.sha256 == hashlib.sha256(data).hexdigest()
    assert receipt.size_bytes == len(data)
    assert len(data.split(b"end_header\n", 1)[1]) == 4 * 17 * 4

    cloud = ply_io.read_3dgs_ply(path)
    assert cloud.shN.shape == (4, 0, 3)
    np.testing.assert_allclose(
        0.5 + 0.28209479 * cloud.sh0, [[1, 1, 1], [0, 1, 0], [0, 0, 1], [1, 0, 0]], atol=1e-6
    )
    np.testing.assert_array_equal(cloud.scales, [[-2, -3, -4]] * 4)
    np.testing.assert_array_equal(cloud.opacities, [2] * 4)
    assert cloud.means.tolist() == [[-1, -1, 1], [-1, -1, 3], [-1, -3, 1], [1, -1, 1]]
    assert receipt.bounds == [-1, -3, 1, 1, -1, 3]
    axes = (cloud.means[[3, 1, 2]] - cloud.means[0]).T / 2
    np.testing.assert_array_equal(axes, receipt.rotation)
    assert np.linalg.det(axes) == 1
    half = math.sqrt(0.5)
    np.testing.assert_allclose(cloud.quats, [[half, half, 0, 0]] * 3 + [[0.5, 0.5, -0.5, 0.5]])
    assert receipt.cameras == [
        dict(time_s=t, position=[t - 3.5, -1, 0], forward=[1, 0, 0], up=[0, -1, 0])
        for t in range(3)
    ]


def test_rotated_ego_pose_and_unnormalized_source_quaternion(scene, tmp_path):
    _edit_manifest(
        scene / "drive.json",
        yaw=[0, math.pi / 2, math.pi / 2],
        pitch=[0, 0, math.pi / 4],
        roll=[0, 0, math.pi / 2],
    )
    _set_field(scene / "tiles/dense_-1_0.ply", 13, 5)
    dest = tmp_path / "out"
    receipt = build_snapshot(inspect_scene(scene), 1, dest)
    camera = receipt.cameras[1]
    np.testing.assert_allclose(camera["position"], [-3, -1, 0.5], atol=1e-6)
    np.testing.assert_allclose(camera["forward"], [0, 0, 1], atol=1e-6)
    np.testing.assert_allclose(camera["up"], [0, -1, 0], atol=1e-6)
    tilted = receipt.cameras[2]
    half = math.sqrt(0.5)
    np.testing.assert_allclose(tilted["position"], [-1, half / 2, half / 2], atol=1e-6)
    np.testing.assert_allclose(tilted["forward"], [0, half, half], atol=1e-6)
    np.testing.assert_allclose(tilted["up"], [1, 0, 0], atol=1e-6)
    cloud = ply_io.read_3dgs_ply(dest / receipt.file)
    np.testing.assert_allclose(np.linalg.norm(cloud.quats, axis=1), 1, atol=1e-6)


@pytest.mark.parametrize(
    ("time_s", "count"),
    [
        (0, 2),
        (0.25, 3),
        (math.nextafter(0.5, 0), 3),
        (0.5, 4),
        (math.nextafter(1.5, 0), 4),
        (1.5, 3),
        (2, 3),
    ],
)
def test_half_open_lifetimes_and_open_sentinel(scene, tmp_path, time_s, count):
    receipt = build_snapshot(inspect_scene(scene), time_s, tmp_path / "out")
    assert receipt.count == count
    assert receipt.bounds[5] == (3 if count == 4 else 1)


@pytest.mark.parametrize("time_s", [-1, 2.1, float("nan"), float("inf"), True])
def test_invalid_time(scene, tmp_path, time_s):
    with pytest.raises(ValueError, match="time"):
        build_snapshot(inspect_scene(scene), time_s, tmp_path / "out")


def test_road_discs_retained_but_atlas_and_tracks_excluded(scene, tmp_path):
    tiles = json.loads((scene / "map.json").read_text())["tiles"]
    tiles[0]["layer"] = "ground"
    _edit_manifest(scene / "map.json", tiles=tiles)
    (scene / "ground").mkdir()
    (scene / "ground/ground.json").write_text("{}")
    tracks = json.loads((scene / "objects.json").read_text())["objects"]
    tracks[0]["predicted_file"] = "objects/pred.ply"
    (scene / "objects/pred.ply").write_bytes((scene / tracks[0]["file"]).read_bytes())
    _edit_manifest(scene / "objects.json", objects=tracks)
    receipt = build_snapshot(inspect_scene(scene), 1, tmp_path / "out")
    assert receipt.count == 4 and receipt.input_count == 6
    assert not receipt.missing_ground_atlas
    assert receipt.excluded_layers == ["ground_atlas", "mover", "predicted"]


@pytest.mark.parametrize("case", ["only ground", "only ground alive", "nothing alive"])
def test_requires_live_standing_geometry(scene, tmp_path, case):
    tiles = json.loads((scene / "map.json").read_text())["tiles"]
    if case == "only ground":
        for tile in tiles:
            tile["layer"] = "ground"
    elif case == "only ground alive":
        tiles[0]["layer"] = "ground"
        _set_field(scene / tiles[1]["file"], 17, 2)
    else:
        for tile in tiles:
            _set_field(scene / tile["file"], 17, 1.25)
    _edit_manifest(scene / "map.json", tiles=tiles)
    reason = "ground-only" if "ground" in case else "no live"
    with pytest.raises(UnsupportedSceneError, match=reason):
        build_snapshot(inspect_scene(scene), 1, tmp_path / "out")
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize(
    ("column", "value", "message"),
    [
        (13, 0, "quaternion"),
        (10, 100, "scale"),
        (12, -200, "scale"),
        (18, -1, "lifetime"),
        (7, math.nan, "finite"),
    ],
)
def test_invalid_numeric_input(scene, tmp_path, column, value, message):
    _set_field(scene / "tiles/dense_-1_0.ply", column, value)
    with pytest.raises(ValueError, match=message):
        build_snapshot(inspect_scene(scene), 1, tmp_path / "out")
    assert not (tmp_path / "out").exists()


def test_row_and_file_budgets_include_the_receipt(scene, tmp_path):
    inv = inspect_scene(scene)
    good = tmp_path / "good"
    build_snapshot(inv, 1, good)
    size = sum(p.stat().st_size for p in good.iterdir())
    build_snapshot(inv, 1, tmp_path / "exact", SnapshotLimits(max_rows=4, max_bytes=size))
    for limits in [SnapshotLimits(max_rows=3), SnapshotLimits(max_bytes=size - 1)]:
        with pytest.raises(ValueError, match="limit"):
            build_snapshot(inv, 1, tmp_path / "out", limits)
        assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("value", [0, -1, True, math.inf])
def test_limits_must_be_positive_integers(value):
    with pytest.raises(ValueError, match="limits"):
        SnapshotLimits(max_rows=value)
    with pytest.raises(ValueError, match="limits"):
        SnapshotLimits(max_bytes=value)


def test_digest_checked_after_last_live_row(scene, tmp_path):
    inv = inspect_scene(scene)
    first, *others = inv.tiles
    wrong = replace(inv, tiles=(replace(first, sha256="0" * 64), *others))
    with pytest.raises(ValueError, match="tile content changed"):
        build_snapshot(wrong, 1, tmp_path / "out")


def test_rechecks_excluded_input_before_publication(scene, tmp_path, monkeypatch):
    inv = inspect_scene(scene)
    write = ply_io.write_3dgs_ply

    def mutate_excluded(path, cloud):
        write(path, cloud)
        (scene / "objects.json").write_text("{}")

    monkeypatch.setattr(ply_io, "write_3dgs_ply", mutate_excluded)
    with pytest.raises(ValueError, match="changed"):
        build_snapshot(inv, 1, tmp_path / "out")
    assert list(tmp_path.iterdir()) == [scene]


def test_requires_fresh_destination_outside_release(scene, tmp_path):
    inv = inspect_scene(scene)
    dest = tmp_path / "good"
    build_snapshot(inv, 1, dest)
    alias = tmp_path / "latest"
    alias.symlink_to(scene, target_is_directory=True)
    before = _contents(tmp_path)
    for path in [scene, scene / "tiles/out", alias / "out", dest, dest / "snapshot.ply"]:
        with pytest.raises((ValueError, FileExistsError)):
            build_snapshot(inv, 1, path)
    assert _contents(tmp_path) == before


@pytest.mark.parametrize("fault", ["cancel", "interrupt", "reorder", "extra", "nan", "color"])
def test_failure_discards_staging_and_preserves_prior_result(scene, tmp_path, monkeypatch, fault):
    inv = inspect_scene(scene)
    build_snapshot(inv, 0, tmp_path / "good")
    (tmp_path / "current").write_bytes(b"good\n")
    before = _contents(tmp_path)
    write = ply_io.write_3dgs_ply
    cancelled = False

    def faulty_write(path, cloud):
        nonlocal cancelled
        if fault == "interrupt":
            path.write_bytes(b"ply")
            raise OSError("interrupted")
        write(path, cloud)
        if fault == "cancel":
            cancelled = True
        elif fault == "extra":
            path.write_bytes(path.read_bytes() + b"x")
        elif fault == "reorder":
            data = path.read_bytes()
            data = data.replace(b"f_dc_0", b"f_dc_X").replace(b"f_dc_2", b"f_dc_0")
            path.write_bytes(data.replace(b"f_dc_X", b"f_dc_2"))
        else:
            _set_output_value(path, math.nan if fault == "nan" else 0)

    def _set_output_value(path, value):
        data = bytearray(path.read_bytes())
        struct.pack_into("<f", data, len(data) - 68 + 6 * 4, value)
        path.write_bytes(data)

    monkeypatch.setattr(ply_io, "write_3dgs_ply", faulty_write)
    error = {"cancel": InterruptedError, "interrupt": OSError}.get(fault, ValueError)
    with pytest.raises(error):
        build_snapshot(inv, 1, tmp_path / "out", cancelled=lambda: cancelled)
    assert _contents(tmp_path) == before
    assert {p.name for p in tmp_path.iterdir()} == {"good", "current", scene.name}
