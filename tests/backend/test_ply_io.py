from __future__ import annotations

import json
import struct
from unittest.mock import MagicMock

import numpy as np
import pytest

from backend.services.ply_io import (
    GaussianCloud,
    ply_property_names,
    prune_by_opacity,
    read_3dgs_ply,
    write_3dgs_ply,
    write_splat,
)
from tests.conftest import set_reconstruction_config

_SH_C0 = 0.28209479177387814


def _make_cloud(n: int, num_rest_coeffs: int, seed: int = 0) -> GaussianCloud:
    rng = np.random.default_rng(seed)
    return GaussianCloud(
        means=rng.normal(size=(n, 3)).astype(np.float32),
        sh0=rng.normal(size=(n, 3)).astype(np.float32),
        shN=rng.normal(size=(n, num_rest_coeffs, 3)).astype(np.float32),
        opacities=rng.normal(size=(n,)).astype(np.float32),
        scales=rng.normal(size=(n, 3)).astype(np.float32),
        quats=rng.normal(size=(n, 4)).astype(np.float32),
    )


@pytest.mark.parametrize("sh_degree", [0, 2])
def test_write_read_roundtrip_preserves_all_attributes(tmp_path, sh_degree):
    num_rest_coeffs = (sh_degree + 1) ** 2 - 1
    cloud = _make_cloud(7, num_rest_coeffs, seed=sh_degree)

    path = write_3dgs_ply(tmp_path / "splat.ply", cloud)
    assert path == tmp_path / "splat.ply"
    loaded = read_3dgs_ply(path)

    assert loaded.shN.shape == (7, num_rest_coeffs, 3)
    np.testing.assert_array_equal(loaded.means, cloud.means)
    np.testing.assert_array_equal(loaded.sh0, cloud.sh0)
    np.testing.assert_array_equal(loaded.shN, cloud.shN)
    np.testing.assert_array_equal(loaded.opacities, cloud.opacities)
    np.testing.assert_array_equal(loaded.scales, cloud.scales)
    np.testing.assert_array_equal(loaded.quats, cloud.quats)
    for attr in ("means", "sh0", "shN", "opacities", "scales", "quats"):
        assert getattr(loaded, attr).dtype == np.float32


def test_header_property_order_matches_inria_layout(tmp_path):
    expected = (
        ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2"]
        + [f"f_rest_{i}" for i in range(24)]
        + ["opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"]
    )
    assert ply_property_names(2) == expected

    # A written degree-2 file (K = 8 rest coefficients) must list the same
    # properties, in the same order, all as `property float`.
    path = write_3dgs_ply(tmp_path / "deg2.ply", _make_cloud(3, 8))
    header = path.read_bytes().split(b"end_header")[0].decode("ascii")
    lines = header.splitlines()
    assert lines[0] == "ply"
    assert lines[1] == "format binary_little_endian 1.0"
    assert lines.count("element vertex 3") == 1
    prop_lines = [line for line in lines if line.startswith("property")]
    assert prop_lines == [f"property float {name}" for name in expected]


def test_f_rest_is_channel_major(tmp_path):
    # One Gaussian, K=3 rest coefficients: rows are coefficients, columns R/G/B.
    shn = np.array([[[1.0, 2.0, 3.0], [4.0, 5.0, 6.0], [7.0, 8.0, 9.0]]], dtype=np.float32)
    cloud = GaussianCloud(
        means=np.zeros((1, 3), dtype=np.float32),
        sh0=np.zeros((1, 3), dtype=np.float32),
        shN=shn,
        opacities=np.zeros((1,), dtype=np.float32),
        scales=np.zeros((1, 3), dtype=np.float32),
        quats=np.zeros((1, 4), dtype=np.float32),
    )
    path = write_3dgs_ply(tmp_path / "rest.ply", cloud)

    data = path.read_bytes()
    marker = b"end_header\n"
    body = data[data.index(marker) + len(marker):]
    floats = np.frombuffer(body, dtype="<f4")
    # Layout: x y z nx ny nz f_dc(3) | f_rest(9) | opacity scale(3) rot(4).
    f_rest = floats[9:18]
    # Channel-major (INRIA): all R coefficients, then all G, then all B.
    np.testing.assert_array_equal(
        f_rest,
        np.array([1.0, 4.0, 7.0, 2.0, 5.0, 8.0, 3.0, 6.0, 9.0], dtype=np.float32),
    )
    # Normals are written as zeros.
    np.testing.assert_array_equal(floats[3:6], np.zeros(3, dtype=np.float32))


def test_prune_by_opacity_keeps_top_fraction(tmp_path):
    n = 10
    cloud = _make_cloud(n, 0, seed=3)
    cloud.opacities = np.arange(n, dtype=np.float32)  # raw logits 0..9
    # Tag means so row alignment after pruning is verifiable.
    cloud.means = np.column_stack(
        [np.arange(n), np.zeros(n), np.zeros(n)]
    ).astype(np.float32)

    src = write_3dgs_ply(tmp_path / "full.ply", cloud)
    dst = prune_by_opacity(src, tmp_path / "pruned.ply", keep_ratio=0.3)
    assert dst == tmp_path / "pruned.ply"

    pruned = read_3dgs_ply(dst)
    assert pruned.opacities.shape == (3,)
    assert pruned.opacities.tolist() == [9.0, 8.0, 7.0]  # sorted descending
    # Attribute rows travel together with their opacity.
    np.testing.assert_array_equal(pruned.means[:, 0], pruned.opacities)


def test_prune_keeps_at_least_one(tmp_path):
    cloud = _make_cloud(5, 0, seed=4)
    cloud.opacities = np.array([-2.0, 3.0, 0.5, -1.0, 1.0], dtype=np.float32)

    src = write_3dgs_ply(tmp_path / "full.ply", cloud)
    dst = prune_by_opacity(src, tmp_path / "one.ply", keep_ratio=0.0)

    pruned = read_3dgs_ply(dst)
    assert pruned.opacities.shape == (1,)
    assert pruned.opacities[0] == pytest.approx(3.0)


def test_written_ply_readable_by_existing_loader(tmp_path, monkeypatch):
    from backend.services.reconstruction.pointcloud import _load_ply_positions_and_colors
    from backend.services.reconstruction.splat_artifacts import _compute_coverage_gaps

    set_reconstruction_config(monkeypatch, lambda: MagicMock(exports_dir=str(tmp_path)),
    )

    n = 50
    cloud = _make_cloud(n, 8, seed=11)
    cloud.means = np.random.default_rng(11).uniform(-5.0, 5.0, size=(n, 3)).astype(np.float32)
    path = write_3dgs_ply(tmp_path / "splat.ply", cloud)

    # LAS-export path: positions plus SH-DC-derived colors.
    xyz, rgb = _load_ply_positions_and_colors(path)
    assert xyz.shape == (n, 3)
    np.testing.assert_array_equal(xyz, cloud.means.astype(np.float64))
    assert rgb is not None
    expected_rgb = np.clip(0.5 + _SH_C0 * cloud.sh0.astype(np.float64), 0.0, 1.0) * 255.0
    np.testing.assert_allclose(rgb, expected_rgb, atol=1e-9)

    # Coverage-gap path: the header/dtype scan must accept the written layout.
    cells, output_path = _compute_coverage_gaps(path, 7)
    assert output_path == tmp_path.resolve() / "coverage_gaps_7.json"
    assert output_path.exists()
    assert json.loads(output_path.read_text()) == cells


# ---------------------------------------------------------------------------
# write_splat — compact 32-byte-per-gaussian antimatter15 .splat format
# ---------------------------------------------------------------------------

def _known_cloud(n: int = 2, num_rest_coeffs: int = 3) -> GaussianCloud:
    """A cloud with known, hand-picked values for exact-mapping assertions."""
    return GaussianCloud(
        means=np.array([[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]][:n], dtype=np.float32),
        sh0=np.zeros((n, 3), dtype=np.float32),
        shN=np.ones((n, num_rest_coeffs, 3), dtype=np.float32) * 99.0,  # must be dropped
        opacities=np.array([0.0, 5.0][:n], dtype=np.float32),
        scales=np.zeros((n, 3), dtype=np.float32),  # log(1) = 0 -> exp -> 1.0
        quats=np.tile(np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32), (n, 1)),  # identity
    )


def test_write_splat_output_size_is_32_bytes_per_gaussian(tmp_path):
    cloud = _known_cloud(n=2)
    path = write_splat(cloud, tmp_path / "out.splat", tmp_path)
    assert path == tmp_path / "out.splat"
    assert path.stat().st_size == 32 * 2


def test_write_splat_dc_to_rgb_and_sigmoid_to_alpha_for_known_input(tmp_path):
    # sh0=0 -> rgb = clamp(0.5, 0, 1) * 255 = 127.5 -> truncates to 127.
    # opacity=0 -> sigmoid(0) = 0.5 -> alpha = 127.5 -> truncates to 127.
    cloud = _known_cloud(n=1)
    path = write_splat(cloud, tmp_path / "out.splat", tmp_path)
    raw = path.read_bytes()
    color = raw[24:28]
    assert list(color) == [127, 127, 127, 127]


def test_write_splat_scales_are_exponentiated(tmp_path):
    # log-space scale 0 -> exp(0) = 1.0 -> packed float32 bytes for 1.0.
    cloud = _known_cloud(n=1)
    path = write_splat(cloud, tmp_path / "out.splat", tmp_path)
    raw = path.read_bytes()
    scale_bytes = raw[12:24]
    scales = struct.unpack("<3f", scale_bytes)
    assert scales == pytest.approx((1.0, 1.0, 1.0))


def test_write_splat_packs_the_quaternion_w_first(tmp_path):
    cloud = _known_cloud(n=1)
    cloud.quats = np.array([[0.8, 0.0, -0.6, 0.0]], dtype=np.float32)

    dst = write_splat(cloud, tmp_path / "out.splat", tmp_path)

    assert list(dst.read_bytes()[28:32]) == [230, 128, 51, 128]


def test_write_splat_drops_higher_order_sh(tmp_path):
    # Two clouds identical except shN (which must be ignored) produce identical bytes.
    cloud_a = _known_cloud(n=2, num_rest_coeffs=3)
    cloud_b = _known_cloud(n=2, num_rest_coeffs=3)
    cloud_b.shN = cloud_b.shN * -1.0  # wildly different higher-order SH
    bytes_a = write_splat(cloud_a, tmp_path / "a.splat", tmp_path).read_bytes()
    bytes_b = write_splat(cloud_b, tmp_path / "b.splat", tmp_path).read_bytes()
    assert bytes_a == bytes_b
    # Also true for a different K (shN shape is not part of the output at all).
    cloud_c = _known_cloud(n=2, num_rest_coeffs=8)
    bytes_c = write_splat(cloud_c, tmp_path / "c.splat", tmp_path).read_bytes()
    assert bytes_c == bytes_a


def test_write_splat_sorts_by_opacity_descending(tmp_path):
    cloud = GaussianCloud(
        means=np.array([[0.0, 0, 0], [1.0, 0, 0], [2.0, 0, 0]], dtype=np.float32),
        sh0=np.zeros((3, 3), dtype=np.float32),
        shN=np.zeros((3, 0, 3), dtype=np.float32),
        opacities=np.array([-1.0, 5.0, 2.0], dtype=np.float32),  # unsorted logits
        scales=np.zeros((3, 3), dtype=np.float32),
        quats=np.tile(np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32), (3, 1)),
    )
    path = write_splat(cloud, tmp_path / "sorted.splat", tmp_path)
    raw = path.read_bytes()
    xs = [struct.unpack("<f", raw[i * 32 : i * 32 + 4])[0] for i in range(3)]
    # Opacity order 5.0, 2.0, -1.0 -> means x order 1.0, 2.0, 0.0.
    assert xs == pytest.approx([1.0, 2.0, 0.0])


def test_write_splat_rejects_path_outside_output_root(tmp_path):
    with pytest.raises(ValueError, match="outside the export directory"):
        write_splat(
            _known_cloud(n=1),
            tmp_path / "exports" / ".." / "exports2" / "out.splat",
            tmp_path / "exports",
        )


# ---------------------------------------------------------------------------
# Scalar vertex PLY reading for point-cloud export and coverage gaps
# ---------------------------------------------------------------------------

_STRUCT = {"float": "f", "double": "d", "uchar": "B", "int": "i"}


def _vertex_ply(path, fmt, properties, rows, newline="\n", declared=None):
    header = ["ply", f"format {fmt} 1.0", f"element vertex {declared or len(rows)}"]
    header += [f"property {kind} {name}" for name, kind in properties]
    header += ["end_header", ""]
    if fmt == "ascii":
        body = "".join(" ".join(str(v) for v in row) + "\n" for row in rows).encode()
    else:
        order = "<" if fmt == "binary_little_endian" else ">"
        code = order + "".join(_STRUCT[kind] for _name, kind in properties)
        body = b"".join(struct.pack(code, *row) for row in rows)
    path.write_bytes(newline.join(header).encode("ascii") + body)
    return path


_XYZ = [("x", "float"), ("y", "float"), ("z", "float")]
_POINTS = [(0.0, 1.0, 2.0), (3.5, -4.0, 5.0)]


def _load(path):
    from backend.services.reconstruction.pointcloud import _load_ply_positions_and_colors

    return _load_ply_positions_and_colors(path)


@pytest.mark.parametrize("fmt", ["ascii", "binary_little_endian"])
@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_loader_positions_without_colour(tmp_path, fmt, newline):
    xyz, rgb = _load(_vertex_ply(tmp_path / "a.ply", fmt, _XYZ, _POINTS, newline))

    assert xyz.dtype == np.float64
    np.testing.assert_array_equal(xyz, np.array(_POINTS))
    assert rgb is None


@pytest.mark.parametrize("fmt", ["ascii", "binary_little_endian"])
def test_loader_rgb_beside_extra_properties(tmp_path, fmt):
    properties = [("quality", "int"), ("x", "double"), ("y", "double"), ("z", "double")]
    properties += [("red", "uchar"), ("green", "uchar"), ("blue", "uchar")]
    rows = [(7, 1.0, 2.0, 3.0, 10, 20, 255)]

    xyz, rgb = _load(_vertex_ply(tmp_path / "a.ply", fmt, properties, rows))

    np.testing.assert_array_equal(xyz, [[1.0, 2.0, 3.0]])
    assert rgb.dtype == np.uint8
    np.testing.assert_array_equal(rgb, [[10, 20, 255]])


@pytest.mark.parametrize("fmt", ["ascii", "binary_little_endian"])
def test_loader_gaussian_dc_colour(tmp_path, fmt):
    properties = _XYZ + [(f"f_dc_{i}", "float") for i in range(3)]
    rows = [(0.0, 0.0, 0.0, 0.0, 10.0, -10.0)]

    _xyz, rgb = _load(_vertex_ply(tmp_path / "a.ply", fmt, properties, rows))

    np.testing.assert_allclose(rgb, [[127.5, 255.0, 0.0]])


def test_loader_ignores_later_elements(tmp_path):
    path = tmp_path / "a.ply"
    path.write_bytes(
        b"ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\n"
        b"property float z\nelement face 1\nproperty list uchar int vertex_indices\n"
        b"end_header\n1 2 3\n3 0 0 0\n"
    )

    xyz, _rgb = _load(path)

    np.testing.assert_array_equal(xyz, [[1.0, 2.0, 3.0]])


@pytest.mark.parametrize(
    "content, message",
    [
        (b"ply\nformat ascii 1.0\n", "end_header"),
        (b"ply\nformat ascii 1.0\nelement vertex 0\nend_header\n", "no vertices"),
        (
            b"ply\nformat ascii 1.0\nelement vertex 1\nproperty list uchar int a\nend_header\n",
            "list properties",
        ),
        (b"ply\nformat ascii 1.0\nelement vertex 1\nproperty half x\nend_header\n1\n", "half"),
        (
            b"ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nend_header\n1\n",
            "missing y",
        ),
    ],
)
def test_loader_rejects_malformed_files(tmp_path, content, message):
    path = tmp_path / "bad.ply"
    path.write_bytes(content)

    with pytest.raises(RuntimeError, match=message):
        _load(path)


def test_loader_rejects_big_endian(tmp_path):
    path = _vertex_ply(tmp_path / "a.ply", "binary_big_endian", _XYZ, _POINTS)

    with pytest.raises(RuntimeError, match="Big-endian"):
        _load(path)


@pytest.mark.parametrize(
    "fmt, keep",
    [("binary_little_endian", _POINTS), ("binary_little_endian", None), ("ascii", _POINTS[:1])],
    ids=["partial-row", "missing-row", "missing-line"],
)
def test_loader_rejects_truncated_files(tmp_path, fmt, keep):
    path = _vertex_ply(tmp_path / "a.ply", fmt, _XYZ, keep or _POINTS[:1], declared=2)
    if keep == _POINTS and fmt.startswith("binary"):
        path.write_bytes(path.read_bytes()[:-3])

    with pytest.raises(RuntimeError, match="truncated"):
        _load(path)


@pytest.mark.parametrize("fmt", ["ascii", "binary_little_endian"])
def test_coverage_gaps_cells_for_known_points(tmp_path, fmt):
    from backend.services.reconstruction.splat_artifacts import _compute_coverage_gaps

    rows = [(0.0, 0.0, 0.0)] * 10 + [(2.0, 0.0, 0.0)]

    cells, _path = _compute_coverage_gaps(_vertex_ply(tmp_path / "a.ply", fmt, _XYZ, rows), 1)

    assert cells == [{"x": 2.0, "y": 0.0, "z": 0.0, "size": 0.5, "level": "thin"}]


def test_coverage_gaps_reads_past_non_float_properties(tmp_path):
    from backend.services.reconstruction.splat_artifacts import _compute_coverage_gaps

    rows = [(0.0, 0.0, 0.0, 9)] * 10 + [(2.0, 0.0, 0.0, 9)]
    path = _vertex_ply(tmp_path / "a.ply", "binary_little_endian", _XYZ + [("n", "uchar")], rows)

    cells, _path = _compute_coverage_gaps(path, 1)

    assert [cell["x"] for cell in cells] == [2.0]
