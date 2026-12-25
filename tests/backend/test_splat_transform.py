"""Tests for splat_transform — the pinned @playcanvas/splat-transform subprocess wrapper."""
from __future__ import annotations

import json
import os
import re
import subprocess
import zipfile
from itertools import product
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest

from backend.db.models import Reconstruction, Session
from backend.services import splat_transform
from backend.services.ply_io import GaussianCloud, read_3dgs_ply, write_3dgs_ply
from backend.services.splat_transform import cleanup_splat, compress_splat
from tests.conftest import patch_router_config

TOOL_DIR = Path(__file__).resolve().parents[2] / "tools" / "splat-transform"

_PROBE_OK = {"available": True, "node_path": "/usr/bin/node", "npx_path": "/usr/bin/npx"}


def _completed(returncode: int, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=["npx"], returncode=returncode,
                                       stdout=stdout, stderr=stderr)


def test_cleanup_nonzero_exit_raises_runtime_error(tmp_path):
    """A failed subprocess must not be reported as success (#645)."""
    with (
        patch("backend.services.splat_transform.splat_transform_available",
              return_value=_PROBE_OK),
        patch("backend.services.splat_transform.subprocess.run",
              return_value=_completed(1, stderr="npm ERR! network unreachable")),
    ):
        with pytest.raises(RuntimeError) as exc:
            cleanup_splat(tmp_path / "in.ply", tmp_path / "out.ply")
    assert "network unreachable" in str(exc.value)


def test_cleanup_nonzero_exit_without_stderr_reports_returncode(tmp_path):
    with (
        patch("backend.services.splat_transform.splat_transform_available",
              return_value=_PROBE_OK),
        patch("backend.services.splat_transform.subprocess.run",
              return_value=_completed(3)),
    ):
        with pytest.raises(RuntimeError, match="exited 3"):
            cleanup_splat(tmp_path / "in.ply", tmp_path / "out.ply")


def test_compress_nonzero_exit_raises_runtime_error(tmp_path):
    """The sibling wrapper inherits the same guard."""
    with (
        patch("backend.services.splat_transform.splat_transform_available",
              return_value=_PROBE_OK),
        patch("backend.services.splat_transform.subprocess.run",
              return_value=_completed(1, stderr="unsupported format")),
    ):
        with pytest.raises(RuntimeError, match="unsupported format"):
            compress_splat(tmp_path / "in.ply", tmp_path / "out.spz")


def test_timeout_is_reported_as_runtime_error(tmp_path):
    """TimeoutExpired is a SubprocessError, not a RuntimeError — the routers
    would otherwise let it escape as an unhandled 500."""
    with (
        patch("backend.services.splat_transform.splat_transform_available",
              return_value=_PROBE_OK),
        patch("backend.services.splat_transform.subprocess.run",
              side_effect=subprocess.TimeoutExpired(cmd="npx", timeout=300)),
    ):
        with pytest.raises(RuntimeError, match="timed out"):
            cleanup_splat(tmp_path / "in.ply", tmp_path / "out.ply")


def _pinned_version() -> str:
    package = json.loads((TOOL_DIR / "package.json").read_text(encoding="utf-8"))
    return package["dependencies"]["@playcanvas/splat-transform"]


@pytest.fixture
def source(tmp_path):
    # Descending along the diagonal so a Morton reorder is unambiguous.
    n = 128
    rng = np.random.default_rng(3)
    cloud = GaussianCloud(
        means=np.repeat(np.linspace(1, 0, n)[:, None], 3, axis=1),
        sh0=rng.random((n, 3)),
        shN=rng.random((n, 8, 3)),
        opacities=np.repeat([-10, -1, 0, 2], n // 4),
        scales=np.full((n, 3), -3.0),
        quats=np.tile([1.0, 0, 0, 0], (n, 1)),
    )
    return write_3dgs_ply(tmp_path / "source splat.ply", cloud)


@pytest.mark.contract
def test_cleanup_actions_match_pinned_cli_usage(source, monkeypatch):
    """3.13.1 usage: [options] input [actions] output. Decimate must be the last action."""
    monkeypatch.chdir(source.parent)
    monkeypatch.setattr(splat_transform, "splat_transform_available", lambda: _PROBE_OK)
    version = _pinned_version()
    assert re.fullmatch(r"\d+\.\d+\.\d+", version)
    dst = source.parent / "out.ply"

    def run(argv, **kwargs):
        assert Path(kwargs["cwd"]) == TOOL_DIR
        assert argv[:4] == [
            "/usr/bin/npx", "--no-install", "--offline", f"@playcanvas/splat-transform@{version}",
        ]
        flags = ["--ply-logit-opacity", *(["-g", "cpu"] if ratio is not None else [])]
        assert argv[4:-1] == [*flags, str(source), *actions]
        staged = Path(argv[-1])
        assert staged.is_absolute() and staged != dst and staged.suffix == ".ply"
        staged.write_bytes(source.read_bytes())
        return _completed(0, stdout="done")

    monkeypatch.setattr(splat_transform.subprocess, "run", run)
    for floor, degree, ratio, morton in product(
        (None, 0, 0.2), (None, 0, 1, 2, 3), (None, 0.125, 1), (False, True)
    ):
        actions = ["-N"]
        if floor:
            actions += ["-V", "opacity,gte,0.2"]
        if degree is not None:
            actions += ["-H", str(degree)]
        if morton:
            actions += ["-m"]
        if ratio is not None:
            actions += ["-d", "12.5%" if ratio == 0.125 else "100%"]
        result = cleanup_splat(
            Path(source.name), Path(dst.name), opacity_floor=floor,
            sh_bands=degree, decimate=ratio, morton=morton,
        )
        assert result.returncode == 0
        assert result.stdout == "done"
        assert dst.read_bytes() == source.read_bytes()


@pytest.mark.contract
@pytest.mark.parametrize(
    ("fmt", "quality", "flags"),
    [
        ("spz", None, []),
        ("sog", None, ["-g", "cpu", "--sog-version", "2"]),
        ("sog", 7, ["-g", "cpu", "--sog-version", "2", "-i", "7"]),
        ("compressed.ply", None, []),
    ],
)
def test_compress_uses_output_extension(source, monkeypatch, fmt, quality, flags):
    def run(argv, **kwargs):
        if "--info" in argv:
            return _completed(0, stdout='{"gaussian":true,"numGaussians":128}')
        assert argv[4:-1] == [*flags, str(source)]
        staged = Path(argv[-1])
        assert staged.name.endswith(f".{fmt}")
        staged.write_bytes(b"compressed")
        return _completed(0)

    monkeypatch.setattr(splat_transform, "splat_transform_available", lambda: _PROBE_OK)
    monkeypatch.setattr(splat_transform.subprocess, "run", run)
    dst = source.with_name(f"out.{fmt}")
    compress_splat(source, dst, format=fmt, quality=quality)
    assert dst.read_bytes() == b"compressed"


def test_tool_dir_lockfile_pins_the_exact_version():
    version = _pinned_version()
    lock = json.loads((TOOL_DIR / "package-lock.json").read_text(encoding="utf-8"))
    locked = lock["packages"]["node_modules/@playcanvas/splat-transform"]
    assert lock["packages"][""]["dependencies"]["@playcanvas/splat-transform"] == version
    assert locked["version"] == version
    assert locked["integrity"].startswith("sha512-")


def _probe_with_tool_dir(monkeypatch, tool_dir):
    monkeypatch.setattr(splat_transform, "SPLAT_TRANSFORM_TOOL_DIR", tool_dir)
    monkeypatch.setattr(splat_transform.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(
        splat_transform.subprocess, "run", lambda *a, **k: _completed(0, stdout="v22.12.0")
    )
    splat_transform.clear_splat_transform_cache()
    try:
        return splat_transform.splat_transform_available()
    finally:
        splat_transform.clear_splat_transform_cache()


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def test_probe_requires_the_locked_install_at_the_pinned_version(tmp_path, monkeypatch):
    tool_dir = tmp_path / "splat-transform"
    _write_json(
        tool_dir / "package.json", {"dependencies": {"@playcanvas/splat-transform": "3.8.0"}}
    )

    missing = _probe_with_tool_dir(monkeypatch, tool_dir)
    assert missing["available"] is False
    assert "npm ci --prefix tools/splat-transform" in missing["reason"]

    installed = tool_dir / "node_modules" / "@playcanvas" / "splat-transform" / "package.json"
    _write_json(installed, {"version": "3.7.0"})
    stale = _probe_with_tool_dir(monkeypatch, tool_dir)
    assert stale["available"] is False
    assert stale["installed_version"] == "3.7.0"

    _write_json(installed, {"version": "3.8.0"})
    assert not _probe_with_tool_dir(monkeypatch, tool_dir)["available"]
    binary_name = "splat-transform.cmd" if os.name == "nt" else "splat-transform"
    binary = tool_dir / "node_modules" / ".bin" / binary_name
    binary.parent.mkdir()
    binary.touch(mode=0o755)
    ready = _probe_with_tool_dir(monkeypatch, tool_dir)
    assert ready["available"] is True
    assert ready["pinned_version"] == ready["installed_version"] == "3.8.0"
    assert splat_transform.splat_transform_available()["available"]
    binary.unlink()
    assert not splat_transform.splat_transform_available()["available"]
    splat_transform.clear_splat_transform_cache()


def test_probe_refuses_a_version_range(tmp_path, monkeypatch):
    tool_dir = tmp_path / "splat-transform"
    _write_json(
        tool_dir / "package.json", {"dependencies": {"@playcanvas/splat-transform": "^3.8.0"}}
    )
    probe = _probe_with_tool_dir(monkeypatch, tool_dir)
    assert probe["available"] is False
    assert probe["pinned_version"] is None


def test_unavailable_tool_raises_install_guidance(tmp_path):
    probe = {**_PROBE_OK, "available": False, "reason": "splat-transform is not installed"}
    with (
        patch("backend.services.splat_transform.splat_transform_available", return_value=probe),
        patch("backend.services.splat_transform.subprocess.run") as run,
    ):
        with pytest.raises(RuntimeError, match="not installed"):
            cleanup_splat(tmp_path / "in.ply", tmp_path / "out.ply")
    run.assert_not_called()


@pytest.mark.parametrize("failure", ["no file", "truncated", "wrong fields", "exit", "missing npx"])
def test_failed_cleanup_preserves_existing_file(source, monkeypatch, failure):
    monkeypatch.chdir(source.parent)
    dst = source.with_name("cleaned.ply")
    dst.write_bytes(b"previous output")

    def run(argv, **kwargs):
        staged = Path(argv[-1])
        if failure == "missing npx":
            raise FileNotFoundError("npx")
        if failure == "wrong fields":
            staged.write_bytes(source.read_bytes().replace(b"rot_1", b"rot_0"))
        elif failure != "no file":
            staged.write_bytes(source.read_bytes()[:-1])
        return _completed(1 if failure == "exit" else 0)

    monkeypatch.setattr(splat_transform, "splat_transform_available", lambda: _PROBE_OK)
    monkeypatch.setattr(splat_transform.subprocess, "run", run)
    with pytest.raises(RuntimeError):
        cleanup_splat(source, dst)
    assert dst.read_bytes() == b"previous output"
    assert set(dst.parent.iterdir()) == {dst, source}


@pytest.mark.parametrize("metadata", ["not json", "[]", '{"gaussian":true,"numGaussians":0}'])
def test_failed_compression_check_preserves_prior_result(source, monkeypatch, metadata):
    dst = source.with_suffix(".spz")
    dst.write_bytes(b"previous output")

    def run(argv):
        if "--info" in argv:
            return _completed(0, stdout=metadata)
        Path(argv[-1]).write_bytes(b"damaged file")
        return _completed(0)

    monkeypatch.setattr(splat_transform, "_run_splat_transform", run)
    with pytest.raises(RuntimeError):
        compress_splat(source, dst)
    assert dst.read_bytes() == b"previous output"
    assert set(dst.parent.iterdir()) == {dst, source}


def test_only_transform_ply_into_separate_matching_outputs(source):
    with patch("backend.services.splat_transform._run_splat_transform") as run:
        with pytest.raises(RuntimeError, match="PLY input"):
            cleanup_splat(source.with_suffix(".mjs"), source)
        with pytest.raises(RuntimeError, match="separate output"):
            cleanup_splat(source, source)
        with pytest.raises(RuntimeError, match="matching"):
            compress_splat(source, source.with_suffix(".spz"), format="sog")
    run.assert_not_called()


@pytest.fixture
def reconstruction(source, db_session):
    rec = Reconstruction(
        session=Session(name="Test"), status="complete", splat_path=str(source),
    )
    db_session.add(rec)
    db_session.commit()
    with patch_router_config() as cfg:
        cfg.return_value.exports_dir = str(source.parent)
        yield f"/reconstruction/{rec.id}"


@pytest.fixture
def installed_cli():
    binary = TOOL_DIR / "node_modules" / "@playcanvas" / "splat-transform" / "bin" / "cli.mjs"
    if not binary.exists():
        pytest.skip("install the pinned tool with npm ci --prefix tools/splat-transform")
    splat_transform.clear_splat_transform_cache()
    probe = splat_transform.splat_transform_available()
    assert probe["available"], probe["reason"]
    assert probe["installed_version"] == _pinned_version()
    return [probe["node_path"], str(binary)]


def test_real_cleanup_options_and_retry(client, reconstruction, source, installed_cli):
    original = read_3dgs_ply(source)
    original_bytes = source.read_bytes()
    url = f"{reconstruction}/splat-transform-cleanup"
    response = client.post(url)
    assert response.status_code == 201, response.text
    dst = Path(response.json()["cleaned_path"])
    default = read_3dgs_ply(dst)
    assert default.shN.shape == (96, 0, 3)
    np.testing.assert_allclose(default.means, original.means[32:][::-1])
    np.testing.assert_allclose(default.opacities, original.opacities[32:][::-1])

    response = client.post(url, json={"opacity_floor": 0.5, "sh_bands": 1, "morton": False})
    assert response.status_code == 201, response.text
    filtered = read_3dgs_ply(dst)
    # The CLI converts linear 0.5 to logit 0 and includes equality.
    np.testing.assert_array_equal(filtered.opacities, original.opacities[64:])
    np.testing.assert_allclose(filtered.shN, original.shN[64:, :3])
    for name in ("means", "sh0", "scales", "quats"):
        np.testing.assert_allclose(getattr(filtered, name), getattr(original, name)[64:])

    response = client.post(url, json={"opacity_floor": 0, "sh_bands": None, "morton": False})
    assert response.status_code == 201, response.text
    np.testing.assert_array_equal(read_3dgs_ply(dst).shN, original.shN)

    response = client.post(url, json={"opacity_floor": 0.2, "sh_bands": None, "decimate": 0.5})
    assert response.status_code == 201, response.text
    assert read_3dgs_ply(dst).shN.shape == (48, 8, 3)

    good = dst.read_bytes()
    response = client.post(url, json={"opacity_floor": 0.99})
    assert response.status_code == 422
    assert dst.read_bytes() == good
    assert client.get(f"{reconstruction}/splat").content == original_bytes


def test_real_cleanup_accepts_header_comments(source, installed_cli):
    """The CLI copies input comments to its output, ahead of the element line."""
    header = b"format binary_little_endian 1.0\n"
    comment = b"comment " + b"x" * 5000 + b"\n"
    source.write_bytes(source.read_bytes().replace(header, header + comment, 1))
    dst = source.with_name("cleaned.ply")

    cleanup_splat(source, dst, opacity_floor=None, sh_bands=None, morton=False)

    assert comment in dst.read_bytes()
    np.testing.assert_array_equal(read_3dgs_ply(dst).shN, read_3dgs_ply(source).shN)


@pytest.mark.parametrize(
    ("body", "extension"),
    [(None, "spz"), ({"format": "sog", "quality": 2}, "sog"),
     ({"format": "compressed.ply"}, "compressed.ply")],
)
def test_real_compress_and_retry(client, reconstruction, installed_cli, body, extension):
    url = f"{reconstruction}/splat-transform-compress"
    for _ in range(2):
        response = client.post(url, json=body)
        assert response.status_code == 201, response.text
        dst = Path(response.json()["compressed_path"])
        assert dst.name == f"splat_compressed.{extension}"
        # Decode the published file fully, including its compressed payload.
        decoded = dst.with_name("decoded.ply")
        info = subprocess.run(
            [*installed_cli, "-w", str(dst), "--info", "json", str(decoded)],
            capture_output=True, text=True, check=True, timeout=30,
        )
        assert decoded.stat().st_size > 128 * 3 * 4
        metadata = json.loads(info.stdout)
        assert metadata["gaussian"]
        assert metadata["numGaussians"] == 128
        assert metadata["shBands"] == 2
    if extension == "sog":
        # Older viewers cannot open the CLI's default, format 3.
        with zipfile.ZipFile(dst) as archive:
            assert json.loads(archive.read("meta.json"))["version"] == 2


@pytest.mark.parametrize(
    ("action", "body", "field"),
    [
        ("cleanup", {"opacity_floor": 1}, "opacity_floor"),
        ("compress", {"quality": 5}, "quality"),
        ("compress", {"format": "compressed.ply", "quality": 1}, "quality"),
    ],
)
def test_unsupported_options_are_rejected(client, reconstruction, action, body, field):
    with patch("backend.services.splat_transform.subprocess.run") as run:
        response = client.post(f"{reconstruction}/splat-transform-{action}", json=body)
    assert response.status_code == 422
    assert field in response.text
    run.assert_not_called()


def test_missing_tool_disables_both_routes(client, reconstruction, source, monkeypatch):
    monkeypatch.setattr(splat_transform.shutil, "which", lambda _: None)
    splat_transform.clear_splat_transform_cache()
    try:
        with patch("backend.services.splat_transform.subprocess.run") as run:
            probe = client.get("/reconstruction/splat-transform-available").json()
            assert not probe["available"]
            for action in ("cleanup", "compress"):
                response = client.post(f"{reconstruction}/splat-transform-{action}")
                assert response.status_code == 422
                assert "Node.js" in response.json()["detail"]
            run.assert_not_called()
        assert client.get(f"{reconstruction}/splat").content == source.read_bytes()
    finally:
        splat_transform.clear_splat_transform_cache()


def test_truncated_compressed_ply_retry_preserves_export(source, installed_cli, monkeypatch):
    """An intact header can still describe a file that is missing the end of its SH data."""
    dst = source.with_name("previous.compressed.ply")
    dst.write_bytes(b"previous export")
    run = splat_transform._run_splat_transform

    def truncate_after_encode(args):
        result = run(args)
        if args[-1].endswith(".compressed.ply"):
            staged = Path(args[-1])
            with staged.open("r+b") as stream:
                stream.truncate(staged.stat().st_size - 1)
        return result

    monkeypatch.setattr(splat_transform, "_run_splat_transform", truncate_after_encode)
    with pytest.raises(RuntimeError):
        compress_splat(source, dst, format="compressed.ply")
    assert dst.read_bytes() == b"previous export"
