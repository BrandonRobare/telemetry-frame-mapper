"""Synthetic Dashsplat release, independent of the inspector's schema constants."""

import hashlib
import json
import math
import os
import struct
from pathlib import Path

import numpy as np
import pytest

from backend.services.ply_io import read_3dgs_ply
from backend.services.tesla.scene import inspect_scene

pytestmark = pytest.mark.integration
_FIELDS = (
    "x y z nx ny nz f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 "
    "rot_0 rot_1 rot_2 rot_3 t_birth t_death e0 s1 e1 s2 e2"
).split()
_WEST = "tiles/dense_-1_0.ply"
_EAST = "tiles/dense_0_0.ply"
_MOVER = "objects/w0-1.ply"
_OPEN = 1e9


def _row(xyz, rgb, birth=0, death=_OPEN, quat=(1, 0, 0, 0)):
    dc = [(c - 0.5) / 0.28209479177387814 for c in rgb]
    return (*xyz, 0, 0, 0, *dc, 2, -2, -3, -4, *quat, birth, death, 1, *([_OPEN] * 4))


def _write_ply(path, rows, width=24):
    header = ["ply", "format binary_little_endian 1.0", f"element vertex {len(rows)}"]
    header += [f"property float {name}" for name in _FIELDS[:width]]
    with path.open("wb") as stream:
        stream.write(("\n".join(header) + "\nend_header\n").encode("ascii"))
        for row in rows:
            stream.write(struct.pack(f"<{width}f", *row[:width]))


def _json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")


def build_scene(tmp_path: Path) -> Path:
    """Make adjacent 32 m standing tiles and a separate moving scan in a fresh release."""
    root = tmp_path / "progress-1"
    (root / "tiles").mkdir(parents=True)
    (root / "objects").mkdir()
    # At 1 s, RGB point east, north and up from the white marker. Red has +90° yaw.
    half = math.sqrt(0.5)
    _write_ply(
        root / _WEST,
        [
            _row((-1, 1, 1), (1, 1, 1)),
            _row((-1, 3, 1), (0, 1, 0), birth=0.5, death=1.5),
            _row((-1, 1, 3), (0, 0, 1), birth=0.25),
        ],
    )
    _write_ply(root / _EAST, [_row((1, 1, 1), (1, 0, 0), quat=(half, 0, 0, half))])
    _write_ply(root / _MOVER, [_row((0, 0, 1), (1, 0, 1))])
    tiles = [
        dict(id="dense_-1_0", file=_WEST, count=3, bbox=[-1, 1, 1, -1, 3, 3]),
        dict(id="dense_0_0", file=_EAST, count=1, bbox=[1, 1, 1, 1, 1, 1]),
    ]
    for tile in tiles:
        tile.update(kind="static", layer="objects", t_min=0, t_max=2)
    _json(root / "map.json", dict(tiles=tiles, t_end=2, sky=None))
    track = dict(t=[0, 2], x=[-1, 1], y=[2, 2], z=[0, 0], yaw=[0, 0])
    mover = dict(id="w0-1", file=_MOVER, t_first=0, t_last=2, track=track)
    _json(root / "objects.json", {"objects": [mover]})
    zeros = [0, 0, 0]
    _json(
        root / "drive.json",
        dict(
            t=[0, 1, 2],
            x=[-4, -3, -2],
            y=zeros,
            z=zeros,
            yaw=zeros,
            pitch=zeros,
            roll=zeros,
            duration=2,
            fps=1,
            speed=[1, 1, 1],
        ),
    )
    front = dict(
        model="PINHOLE",
        width=64,
        height=48,
        params=[32, 32, 32, 24],
        T_ego_cam=[[0, 0, 1, 0.5], [-1, 0, 0, 0], [0, -1, 0, 1], [0, 0, 0, 1]],
    )
    _json(root / "rig.json", {"cameras": {"front": front}})
    return root


def test_strict_dji_reader_accepts_sh0_and_refuses_timed_rows(tmp_path):
    row = _row((-1, 1, 1), (1, 0, 0))
    path = tmp_path / "control.ply"
    _write_ply(path, [row], 17)
    cloud = read_3dgs_ply(path)
    assert cloud.means.tolist() == [[-1, 1, 1]]
    assert cloud.shN.shape == (1, 0, 3)
    _write_ply(path, [row])
    with pytest.raises(RuntimeError, match="vertex properties do not match"):
        read_3dgs_ply(path)


@pytest.fixture
def scene(tmp_path):
    return build_scene(tmp_path)


def test_inspect_release_read_only(scene):
    files = {
        p.relative_to(scene).as_posix(): p.read_bytes() for p in scene.rglob("*") if p.is_file()
    }
    result = inspect_scene(scene)
    assert result.root == scene.resolve()
    assert result.duration_s == 2
    assert not result.has_ground_atlas
    assert [p.time_s for p in result.poses] == [0, 1, 2]
    assert result.poses[0].xyz == (-4, 0, 0)
    assert result.poses[-1].xyz == (-2, 0, 0)
    assert result.front_extrinsic[0] == (0, 0, 1, 0.5)
    west, east, mover = result.tiles
    assert [(t.layer, t.count) for t in result.tiles] == [
        ("objects", 3),
        ("objects", 1),
        ("mover", 1),
    ]
    assert west.bounds == (-1, 1, 1, -1, 3, 3)
    assert west.coordinates == east.coordinates == "ENU metres"
    assert mover.coordinates == "object-local metres"
    assert mover.bounds == (0, 0, 1, 0, 0, 1)
    for tile in result.tiles:
        assert tile.record_bytes == 96 and tile.sh_degree == 0
        assert tile.time_base == "front-camera seconds"
    for entry in (*result.manifests, *result.tiles):
        data = files.pop(entry.name)
        assert entry.size_bytes == len(data)
        assert entry.sha256 == hashlib.sha256(data).hexdigest()
        assert (scene / entry.name).read_bytes() == data
    assert not files
    rows = np.vstack([*result.iter_rows(west), *result.iter_rows(east)])
    np.testing.assert_allclose(
        0.5 + 0.28209479 * rows[:, 6:9], [[1, 1, 1], [0, 1, 0], [0, 0, 1], [1, 0, 0]], atol=1e-6
    )
    assert rows[1, 17:19].tolist() == [0.5, 1.5]
    result.verify_unchanged()


def test_ground_and_predicted_scans_stay_separate(scene):
    path = scene / "map.json"
    manifest = json.loads(path.read_text())
    manifest["tiles"][0]["layer"] = "ground"
    _json(path, manifest)
    path = scene / "objects.json"
    movers = json.loads(path.read_text())
    predicted = "objects/w0-1.pred.ply"
    (scene / predicted).write_bytes((scene / _MOVER).read_bytes())
    movers["objects"][0]["predicted_file"] = predicted
    _json(path, movers)
    assert [t.layer for t in inspect_scene(scene).tiles] == [
        "ground",
        "objects",
        "mover",
        "predicted",
    ]


@pytest.mark.parametrize("name", ["map.json", "drive.json", "rig.json", _WEST, _MOVER])
def test_missing_required_input(scene, name):
    (scene / name).unlink()
    with pytest.raises(ValueError, match="missing|unsupported"):
        inspect_scene(scene)


def test_cache_alone_is_unsupported(tmp_path):
    (tmp_path / "rsb").mkdir()
    _json(tmp_path / "rsb/index.json", {"tiles": {}})
    with pytest.raises(ValueError, match="cache"):
        inspect_scene(tmp_path)


@pytest.mark.parametrize(
    "name", ["drive.json", "rig.json", "map.json", "objects.json", "tiles", _WEST, _MOVER]
)
def test_reject_external_symlink(scene, tmp_path, name):
    entry = scene / name
    target = entry.rename(tmp_path / "outside")
    entry.symlink_to(target, target_is_directory=target.is_dir())
    with pytest.raises(ValueError, match="alias|outside"):
        inspect_scene(scene)


def test_reject_mutable_scene_pointer_and_replaced_release(scene, tmp_path):
    alias = tmp_path / "latest"
    alias.symlink_to(scene, target_is_directory=True)
    with pytest.raises(ValueError, match="alias"):
        inspect_scene(alias)
    result = inspect_scene(scene)
    scene.rename(tmp_path / "old")
    build_scene(tmp_path)
    with pytest.raises(ValueError, match="changed"):
        result.verify_unchanged()


@pytest.mark.parametrize(
    ("update", "error"),
    [
        (dict(file="../escape.ply"), "path"),
        (dict(file="tiles/../tiles/dense_0_0.ply"), "path"),
        (dict(file=r"tiles\dense_0_0.ply"), "path"),
        (dict(file="/tiles/absolute.ply"), "path"),
        (dict(id="dense_-1_0"), "duplicate"),
        (dict(file=_WEST), "duplicate"),
        (dict(count=10**15), "count"),
        (dict(count=True), "count"),
        (dict(count=2), "count"),
        (dict(bbox=[0] * 6), "bounds"),
        (dict(kind="transient"), "unsupported"),
        (dict(layer="other"), "unsupported"),
    ],
)
def test_reject_invalid_tile_metadata(scene, update, error):
    path = scene / "map.json"
    data = json.loads(path.read_text())
    data["tiles"][1].update(update)
    _json(path, data)
    with pytest.raises(ValueError, match=error):
        inspect_scene(scene)


@pytest.mark.parametrize(
    ("damage", "error"),
    [
        (lambda data: data[:-1], "length"),
        (lambda data: data + b"x", "length"),
        (lambda data: data.replace(b"vertex 1", b"vertex 99999999999999"), "count"),
        (lambda data: data.replace(b"float x", b"float y"), "layout"),
        (lambda data: data.replace(b"little_endian", b"big_endian"), "layout"),
        (lambda data: data[:-96] + struct.pack("<f", math.nan) + data[-92:], "finite"),
    ],
)
def test_reject_unsupported_ply(scene, damage, error):
    tile = scene / _EAST
    tile.write_bytes(damage(tile.read_bytes()))
    with pytest.raises(ValueError, match=error):
        inspect_scene(scene)


@pytest.mark.parametrize("name", [_EAST, "rig.json", "objects.json"])
def test_reject_same_length_edits_even_with_restored_mtime(scene, name):
    result = inspect_scene(scene)
    path = scene / name
    stamp = path.stat()
    original = path.read_bytes()
    data = bytearray(original)
    if name == _EAST:
        data[-8] ^= 1
    else:
        data[data.index(b"1")] = ord("2")
    path.write_bytes(data)
    os.utime(path, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
    with pytest.raises(ValueError, match="changed"):
        result.verify_unchanged()
    if name == _EAST:
        with pytest.raises(ValueError, match="changed"):
            list(result.iter_rows(result.tiles[1]))


def test_reject_reflection_in_rig(scene):
    path = scene / "rig.json"
    data = json.loads(path.read_text())
    data["cameras"]["front"]["T_ego_cam"][1][0] = 1
    _json(path, data)
    with pytest.raises(ValueError, match="proper rotation"):
        inspect_scene(scene)


def test_reject_non_monotonic_camera_time(scene):
    path = scene / "drive.json"
    data = json.loads(path.read_text())
    data["t"] = [0, 0, 2]
    _json(path, data)
    with pytest.raises(ValueError, match="times"):
        inspect_scene(scene)


def test_reject_oversized_manifest_before_decoding(scene):
    with (scene / "drive.json").open("ab") as stream:
        stream.truncate(16 * 1024**2 + 1)
    with pytest.raises(ValueError, match="manifest length"):
        inspect_scene(scene)


def test_inventory_tracks_optional_indexes_without_opening_textures(scene):
    (scene / "objects.json").unlink()
    result = inspect_scene(scene)
    assert len(result.tiles) == 2
    (scene / "ground").mkdir()
    _json(scene / "ground/ground.json", {"tiles": [{"texture": "unused.png"}]})
    with pytest.raises(ValueError, match="changed"):
        result.verify_unchanged()
    result = inspect_scene(scene)
    assert result.has_ground_atlas
    result.verify_unchanged()


def test_reject_hard_link_alias(scene, tmp_path):
    (tmp_path / "alias").hardlink_to(scene / _WEST)
    with pytest.raises(ValueError, match="alias"):
        inspect_scene(scene)


def test_multiple_chunks_keep_one_digest(scene, monkeypatch):
    monkeypatch.setattr("backend.services.tesla.scene._CHUNK_ROWS", 2)
    result = inspect_scene(scene)
    west = result.tiles[0]
    assert west.sha256 == hashlib.sha256((scene / _WEST).read_bytes()).hexdigest()
    assert [rows.shape for rows in result.iter_rows(west)] == [(2, 24), (1, 24)]


@pytest.mark.parametrize(
    ("tiles", "objects"), [({}, []), ([], []), ([{}], {})], ids=["mapping", "empty", "movers"]
)
def test_reject_scene_without_map_tiles(scene, tiles, objects):
    _json(scene / "map.json", {"tiles": tiles})
    _json(scene / "objects.json", {"objects": objects})
    with pytest.raises(ValueError, match="without map tiles"):
        inspect_scene(scene)


@pytest.mark.parametrize(
    ("change", "error"),
    [
        (lambda movers: movers.append("x"), "unsupported moving object"),
        (lambda movers: movers[0].pop("track"), "unsupported moving object"),
        (lambda movers: movers[0].update(id=1.5), "mover ID"),
        (lambda movers: movers.append(dict(movers[0])), "mover ID"),
    ],
)
def test_reject_invalid_movers(scene, change, error):
    path = scene / "objects.json"
    data = json.loads(path.read_text())
    change(data["objects"])
    _json(path, data)
    with pytest.raises(ValueError, match=error):
        inspect_scene(scene)


@pytest.mark.parametrize("limit", [2, 3])
def test_reject_too_many_scene_files(scene, monkeypatch, limit):
    # Two tiles and one mover with a predicted scan: the second limit is only hit
    # once the predicted file is added.
    path = scene / "objects.json"
    data = json.loads(path.read_text())
    predicted = "objects/predicted.ply"
    (scene / predicted).write_bytes((scene / _MOVER).read_bytes())
    data["objects"][0]["predicted_file"] = predicted
    _json(path, data)
    monkeypatch.setattr("backend.services.tesla.scene._MAX_FILES", limit)
    with pytest.raises(ValueError, match="file count"):
        inspect_scene(scene)
