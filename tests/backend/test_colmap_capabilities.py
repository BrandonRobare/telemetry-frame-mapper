"""Exercise feature discovery independently of the host COLMAP installation."""

import socket
import subprocess
import threading
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from PIL import Image

from backend.services import colmap_capabilities as colmap

pytestmark = pytest.mark.unit


@pytest.fixture
def binary(monkeypatch):
    colmap.clear_capabilities_cache()
    monkeypatch.setattr(colmap.shutil, "which", lambda name: "colmap" if name == "colmap" else None)
    run = Mock()
    monkeypatch.setattr(colmap.subprocess, "run", run)
    yield run
    colmap.clear_capabilities_cache()


def test_missing_install_is_cached_until_a_refresh(binary, monkeypatch):
    with monkeypatch.context() as absent:
        absent.setattr(colmap.shutil, "which", lambda name: None)
        missing = colmap.get_capabilities()
        assert not missing["available"] and not any(missing["features"].values())
    assert colmap.get_capabilities() is missing
    binary.assert_not_called()

    colmap.clear_capabilities_cache()
    banner = "COLMAP 4.1.0dev0"
    help_text = f"{banner}\n  spatial_matcher\n  global_mapper\n"
    binary.side_effect = lambda args, **kwargs: subprocess.CompletedProcess(
        args, 0, help_text if args[1] == "-h" else "", "BundleAdjustmentCaspar"
    )
    found = colmap.get_capabilities()
    assert found["available"] and found["is_v4"]
    assert found["version"] == banner
    assert (found["major"], found["minor"], found["patch"]) == (4, 1, "0dev0")
    assert found["features"] == {
        "spatial_matcher": True,
        "global_mapper": True,
        "pose_prior_mapper": False,
        "caspar": True,
    }


@pytest.mark.parametrize(
    ("version", "expected"), [("version 3.11", (3, 11, "0")), ("unknown", (None, None, None))]
)
def test_unversioned_help_falls_back_to_version_on_stderr(binary, version, expected):
    def run(args, **kwargs):
        message = version if args[1:] == ["version"] else "Available commands"
        return subprocess.CompletedProcess(args, 0, "", message)

    binary.side_effect = run
    caps = colmap.get_capabilities()
    assert caps["version"] is None
    assert (caps["major"], caps["minor"], caps["patch"]) == expected
    assert not caps["is_v4"] and not any(caps["features"].values())


def test_timeout_does_not_advertise_missing_features(binary):
    binary.side_effect = subprocess.TimeoutExpired("colmap", 5)
    caps = colmap.get_capabilities()
    assert caps["available"] and caps["version"] is None
    assert not caps["is_v4"] and not any(caps["features"].values())
    assert binary.call_args.kwargs["timeout"] == 5


_NO_CUDA_3_8 = "COLMAP 3.8 -- Structure-from-Motion\n   (Commit Unknown on Unknown without CUDA)"
_NO_GPU_4 = "COLMAP 4.2.1 (Commit Unknown on Unknown without GPU support, std hash maps)"
_CUDA_3_8 = "COLMAP 3.8 -- Structure-from-Motion\n   (Commit Unknown on Unknown with CUDA)"


@pytest.mark.parametrize(
    ("banner", "option", "platform", "display", "expected"),
    [
        # The Docker image: Debian's COLMAP with no display (OpenGL SIFT aborts).
        (_NO_CUDA_3_8, "--SiftExtraction.use_gpu", "linux", {}, True),
        (_NO_GPU_4, "--FeatureExtraction.use_gpu", "linux", {}, True),
        (_CUDA_3_8, "--SiftExtraction.use_gpu", "linux", {}, False),
        # OpenGL SIFT works with a display, so leave desktops alone.
        (_NO_CUDA_3_8, "--SiftExtraction.use_gpu", "linux", {"DISPLAY": "answers"}, False),
        # WSL sets DISPLAY even while nothing usable is behind it (#1166).
        (_NO_CUDA_3_8, "--SiftExtraction.use_gpu", "linux", {"DISPLAY": "silent"}, True),
        (_NO_CUDA_3_8, "--SiftExtraction.use_gpu", "linux", {"WAYLAND_DISPLAY": "w"}, False),
        (_NO_GPU_4, "--FeatureExtraction.use_gpu", "darwin", {}, False),
        # An option this binary does not list would be rejected.
        (_NO_CUDA_3_8, "--SiftExtraction.other", "linux", {}, False),
    ],
)
def test_cpu_is_forced_only_without_a_usable_gpu(
    binary, monkeypatch, banner, option, platform, display, expected
):
    monkeypatch.setattr(colmap.sys, "platform", platform)
    monkeypatch.setattr(colmap, "_display_answers", lambda name: name == "answers")
    for name in ("DISPLAY", "WAYLAND_DISPLAY"):
        monkeypatch.delenv(name, raising=False)
    for name, value in display.items():
        monkeypatch.setenv(name, value)
    binary.side_effect = lambda args, **kwargs: subprocess.CompletedProcess(
        args, 0, banner if args[1:] == ["-h"] else f"  --help\n  {option} arg (=1)\n", ""
    )

    options = colmap.cpu_options("feature_extractor")

    assert options == ([option, "0"] if expected else [])


def test_cpu_is_not_forced_when_colmap_does_not_answer(binary, monkeypatch):
    monkeypatch.setattr(colmap.sys, "platform", "linux")
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    binary.side_effect = subprocess.TimeoutExpired("colmap", 5)

    assert colmap.cpu_options("feature_extractor") == []


@pytest.mark.parametrize(("reply", "answers"), [(b"\x01\x00\x0b\x00", True), (b"", False)])
def test_a_display_must_reply_not_just_accept_a_connection(reply, answers):
    with socket.create_server(("127.0.0.1", 0)) as server:
        port = server.getsockname()[1]

        def serve():
            connection, _ = server.accept()
            with connection:
                connection.recv(64)
                connection.sendall(reply)

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        assert colmap._display_answers(f"127.0.0.1:{port - 6000}.0") is answers
        thread.join(5)


@pytest.mark.skipif(not hasattr(socket, "AF_UNIX"), reason="local displays use Unix sockets")
@pytest.mark.parametrize("name", ["", "nonsense", ":99999", "127.0.0.1:x", "127.0.0.1:99999"])
def test_an_unreachable_display_does_not_answer(name):
    assert colmap._display_answers(name) is False


@pytest.mark.parametrize(
    ("size", "free_gb", "configured", "expected"),
    [
        # Measured in #1165: 4896x3672 photos took 2.2 GB a thread. 16 and 5 threads were
        # killed with 6.7 GB free, and 2 worked.
        ((4896, 3672), 6.7, 8, 2),
        ((4896, 3672), 64, 8, 8),
        ((1920, 1080), 6.7, 8, 8),
        ((4896, 3672), 0.5, 8, 1),
    ],
)
def test_extraction_threads_fit_in_free_memory(
    binary, monkeypatch, tmp_path, size, free_gb, configured, expected
):
    Image.new("RGB", size).save(tmp_path / "a.jpg")
    monkeypatch.setattr(
        colmap.psutil, "virtual_memory", lambda: SimpleNamespace(available=free_gb * 1e9)
    )
    binary.side_effect = lambda args, **kwargs: subprocess.CompletedProcess(
        args, 0, "  --FeatureExtraction.num_threads arg (=-1)\n", ""
    )

    options = colmap.extraction_thread_options(tmp_path, configured)

    assert options == ["--FeatureExtraction.num_threads", str(expected)]


def test_extraction_threads_are_left_alone_when_the_option_is_unknown(binary, tmp_path):
    binary.side_effect = lambda args, **kwargs: subprocess.CompletedProcess(args, 0, "", "")

    assert colmap.extraction_thread_options(tmp_path, 8) == []
