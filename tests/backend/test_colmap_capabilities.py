"""Exercise feature discovery independently of the host COLMAP installation."""

import subprocess
from unittest.mock import Mock

import pytest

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
