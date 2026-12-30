from __future__ import annotations

import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from backend.routers import system


@pytest.fixture(autouse=True)
def _forget_tool_versions():
    system._versions.clear()


def _missing_tools(*names: str):
    return lambda name: f"/usr/bin/{name}" if name not in names else None


def test_system_resources_returns_fields(client):
    with patch("backend.routers.system.psutil") as mock_psutil:
        mock_psutil.cpu_percent.return_value = 42.5
        mock_psutil.virtual_memory.return_value = MagicMock(used=4e9, total=16e9)
        mock_psutil.disk_usage.return_value = MagicMock(used=100e9, total=500e9)
        mock_psutil.disk_io_counters.return_value = None
        resp = client.get("/system/resources")

    assert resp.status_code == 200
    data = resp.json()
    assert "cpu_pct" in data
    assert "ram_used_gb" in data
    assert "ram_total_gb" in data
    assert "disk_used_gb" in data
    assert "disk_total_gb" in data
    assert "gpu_pct" in data
    assert "vram_used_gb" in data
    assert "gpu_name" in data
    assert "tools" in data
    assert "workflows" in data


def test_system_resources_reports_tools_unavailable(client):
    backend = SimpleNamespace(is_available=MagicMock(return_value=False))
    with (
        patch("backend.routers.system.shutil.which", return_value=None),
        patch("backend.routers.system.importlib.util.find_spec", return_value=None),
        patch("backend.routers.system.get_training_backend", return_value=backend),
        patch(
            "backend.routers.system.accelerator.detect",
            return_value=SimpleNamespace(kind="cpu", device="cpu"),
        ),
    ):
        resp = client.get("/system/resources")

    assert resp.status_code == 200
    body = resp.json()
    assert body["accelerator"] == {
        "kind": "cpu",
        "device": "cpu",
        "description": "CPU",
        "splat_backend": None,
        "splat_backend_available": False,
    }
    for legacy_key in (
        "gpu_available",
        "gsplat_available",
        "msplat_available",
        "splat_training_available",
        "splat_backend",
    ):
        assert legacy_key not in body
    assert body["colmap_available"] is False
    assert {tool["key"] for tool in body["tools"]} == {
        "ffmpeg",
        "exiftool",
        "colmap",
        "torch",
        "gsplat",
        "msplat",
        "sugar",
        "transformers",
    }
    tools = {tool["key"]: tool for tool in body["tools"]}
    assert tools["torch"]["install_commands"] == {
        "cpu": "uv pip install torch torchvision"
    }
    assert tools["gsplat"]["install_commands"] == {}
    assert tools["msplat"]["install_commands"] == {}
    assert tools["sugar"]["install_commands"] == {}
    assert body["workflows"][0]["available"] is False


def test_system_resources_says_when_runs_go_to_a_remote_worker(client):
    assert client.get("/system/resources").json()["remote_worker_enabled"] is False
    with patch("backend.routers.system.get_remote_worker_config", return_value={"enabled": True}):
        assert client.get("/system/resources").json()["remote_worker_enabled"] is True


def test_system_resources_reports_tools_available(client):
    backend = SimpleNamespace(is_available=MagicMock(return_value=True))
    with (
        patch("backend.routers.system.shutil.which", return_value="C:/colmap/bin/colmap.exe"),
        patch("backend.routers.system.importlib.util.find_spec", return_value=object()),
        patch("backend.routers.system.get_training_backend", return_value=backend),
        patch(
            "backend.routers.system.accelerator.detect",
            return_value=SimpleNamespace(kind="cuda", device="cuda"),
        ),
        patch(
            "backend.routers.system._gpu_status",
            return_value={
                "available": True,
                "name": "NVIDIA RTX",
                "gpu_pct": 0,
                "vram_used_gb": 1,
                "vram_total_gb": 8,
            },
        ),
    ):
        resp = client.get("/system/resources")

    assert resp.status_code == 200
    body = resp.json()
    assert body["colmap_available"] is True
    assert body["accelerator"] == {
        "kind": "cuda",
        "device": "cuda",
        "description": "NVIDIA RTX",
        "splat_backend": "cuda_gsplat",
        "splat_backend_available": True,
    }
    tools = {tool["key"]: tool for tool in body["tools"]}
    assert tools["torch"]["install_commands"] == {}
    assert "docs/SETUP.md" in tools["torch"]["install_hint"]
    assert tools["gsplat"]["install_commands"] == {}
    assert "docs/SETUP.md" in tools["gsplat"]["install_hint"]
    assert all("cuda_available" not in tool for tool in body["tools"])
    backend.is_available.assert_called_once_with()


def test_system_resources_reports_installed_but_unusable_gsplat_with_reason(client):
    backend = SimpleNamespace(is_available=MagicMock(return_value=False))

    def fake_spec(name: str):
        if name == "gsplat":
            return SimpleNamespace(origin="/venv/gsplat/__init__.py")
        return None

    with (
        patch("backend.routers.system.shutil.which", return_value=None),
        patch("backend.routers.system.importlib.util.find_spec", side_effect=fake_spec),
        patch("backend.routers.system.get_training_backend", return_value=backend),
        patch(
            "backend.routers.system.accelerator.detect",
            return_value=SimpleNamespace(kind="cuda", device="cuda"),
        ),
        patch(
            "backend.routers.system._gpu_status",
            return_value={
                "available": False,
                "name": None,
                "gpu_pct": None,
                "vram_used_gb": None,
                "vram_total_gb": None,
            },
        ),
    ):
        resp = client.get("/system/resources")

    assert resp.status_code == 200
    body = resp.json()
    tools = {tool["key"]: tool for tool in body["tools"]}
    assert body["accelerator"] == {
        "kind": "cuda",
        "device": "cuda",
        "description": "CUDA accelerator",
        "splat_backend": None,
        "splat_backend_available": False,
    }
    assert tools["gsplat"]["available"] is False
    assert tools["gsplat"]["path"] == "/venv/gsplat/__init__.py"
    assert "no compatible CUDA accelerator" in tools["gsplat"]["error"]
    workflows = {workflow["key"]: workflow for workflow in body["workflows"]}
    assert workflows["gaussian_splat_training"]["available"] is False
    assert "splat_backend" in workflows["gaussian_splat_training"]["missing"]
    backend.is_available.assert_called_once_with()


def test_system_resources_enables_native_metal_training_without_torch(client):
    backend = SimpleNamespace(is_available=MagicMock(return_value=True))

    def fake_spec(name: str):
        if name == "msplat":
            return SimpleNamespace(origin="/venv/msplat/__init__.py")
        return None

    with (
        patch("backend.routers.system.shutil.which", return_value="/opt/homebrew/bin/colmap"),
        patch("backend.routers.system.importlib.util.find_spec", side_effect=fake_spec),
        patch("backend.routers.system.get_training_backend", return_value=backend),
        patch(
            "backend.routers.system.accelerator.detect",
            return_value=SimpleNamespace(kind="metal", device="mps"),
        ),
    ):
        response = client.get("/system/resources")

    assert response.status_code == 200
    body = response.json()
    tools = {tool["key"]: tool for tool in body["tools"]}
    workflows = {workflow["key"]: workflow for workflow in body["workflows"]}
    assert tools["msplat"]["available"] is True
    assert tools["msplat"]["path"] == "/venv/msplat/__init__.py"
    assert tools["gsplat"]["available"] is False
    assert tools["gsplat"]["install_commands"] == {}
    assert tools["gsplat"]["install_hint"] == (
        "gsplat is CUDA-only; Apple-Silicon splat training uses msplat."
    )
    assert tools["torch"]["install_commands"] == {
        "macos": "uv pip install torch torchvision"
    }
    assert "download.pytorch.org" not in str(body)
    assert tools["msplat"]["install_commands"] == {}
    assert "docs/INSTALL.md" in tools["msplat"]["install_hint"]
    assert workflows["gaussian_splat_training"] == {
        "key": "gaussian_splat_training",
        "label": "Gaussian splat training",
        "available": True,
        "missing": [],
    }
    assert body["accelerator"] == {
        "kind": "metal",
        "device": "mps",
        "description": "Apple Metal",
        "splat_backend": "metal_msplat",
        "splat_backend_available": True,
    }
    backend.is_available.assert_called_once_with()


@pytest.mark.parametrize(("system", "key", "command"), [
    ("Darwin", "macos", "brew install exiftool"),
    ("Windows", "windows", "winget install OliverBetz.ExifTool"),
    ("Linux", "ubuntu", "sudo apt install libimage-exiftool-perl"),
])
def test_the_install_command_is_the_one_for_this_computer(client, system, key, command):
    with (
        patch("backend.routers.system.platform.system", return_value=system),
        patch("backend.routers.system.shutil.which", return_value=None),
    ):
        body = client.get("/system/resources").json()
    exiftool = next(tool for tool in body["tools"] if tool["key"] == "exiftool")
    assert exiftool["install_commands"] == {key: command}


def test_system_resources_reports_versions_and_workflows(client):
    def fake_run(args, **kwargs):
        assert kwargs["timeout"] == 2
        exe = args[0]
        return MagicMock(stdout=f"{exe} version 1.2.3\nCopyright", stderr="")

    with (
        patch("backend.routers.system.shutil.which", side_effect=_missing_tools("exiftool")),
        patch("backend.routers.system.subprocess.run", side_effect=fake_run),
        patch("backend.routers.system.importlib.util.find_spec", return_value=None),
        patch("backend.routers.system._gpu_status", return_value={
            "available": False,
            "name": None,
            "gpu_pct": None,
            "vram_used_gb": None,
            "vram_total_gb": None,
        }),
    ):
        resp = client.get("/system/resources")

    assert resp.status_code == 200
    body = resp.json()
    tools = {tool["key"]: tool for tool in body["tools"]}
    assert tools["ffmpeg"]["available"] is True
    assert tools["ffmpeg"]["version"] == "/usr/bin/ffmpeg version 1.2.3"
    assert tools["exiftool"]["available"] is False
    assert len(tools["exiftool"]["install_commands"]) == 1
    workflows = {workflow["key"]: workflow for workflow in body["workflows"]}
    assert workflows["video_geotagging"]["available"] is False
    assert workflows["video_geotagging"]["missing"] == ["exiftool"]
    assert workflows["colmap_reconstruction"]["available"] is True


def test_system_resources_gpu_null_without_nvidia(client):
    with patch("backend.routers.system.psutil") as mock_psutil:
        mock_psutil.cpu_percent.return_value = 10.0
        mock_psutil.virtual_memory.return_value = MagicMock(used=2e9, total=8e9)
        mock_psutil.disk_usage.return_value = MagicMock(used=50e9, total=200e9)
        mock_psutil.disk_io_counters.return_value = None
        with patch("backend.routers.system.pynvml", None):
            resp = client.get("/system/resources")

    assert resp.status_code == 200
    assert resp.json()["gpu_pct"] is None
    assert resp.json()["vram_used_gb"] is None


def test_gpu_workflows_do_not_require_pynvml():
    """A usable CUDA GPU must not be gated on optional telemetry.

    pynvml is what supplies live utilisation/VRAM, and it was undeclared, so
    _gpu_status() reported available=False on every install. That flag was ANDed
    into all three GPU workflows, and the frontend disables the "Compute semantic
    labels" button from the semantic_labeling flag — making Semantic Splats (#331)
    unreachable from the UI even on a working CUDA machine.
    """
    from backend.routers.system import _workflow_statuses

    binaries = {k: {"available": True} for k in ("ffmpeg", "exiftool", "colmap")}
    python_deps = {
        "torch": {"available": True},
        "gsplat": {"available": True},
        "sugar": {"available": True},
        "transformers": {"available": True},
    }
    cuda_accelerator = {"kind": "cuda", "splat_backend_available": True}

    workflows = {
        w["key"]: w for w in _workflow_statuses(binaries, python_deps, cuda_accelerator)
    }

    for key in ("gaussian_splat_training", "sugar_refinement", "semantic_labeling"):
        assert workflows[key]["available"] is True, f"{key} gated on pynvml"
        assert "accelerator_cuda" not in workflows[key]["missing"]


def test_gpu_workflows_still_report_missing_without_cuda():
    """CPU-only hosts must report the structured accelerator/backend gaps."""
    from backend.routers.system import _workflow_statuses

    binaries = {k: {"available": True} for k in ("ffmpeg", "exiftool", "colmap")}
    python_deps = {
        "torch": {"available": True},
        "gsplat": {"available": False},
        "sugar": {"available": True},
        "transformers": {"available": True},
    }
    cpu_accelerator = {"kind": "cpu", "splat_backend_available": False}

    workflows = {
        w["key"]: w for w in _workflow_statuses(binaries, python_deps, cpu_accelerator)
    }

    assert workflows["gaussian_splat_training"]["available"] is False
    assert workflows["gaussian_splat_training"]["missing"] == ["splat_backend"]
    assert "accelerator_cuda" in workflows["semantic_labeling"]["missing"]


def test_failing_tool_probe_reports_a_short_error_and_logs_the_cause(monkeypatch, caplog):
    system._warn_once.cache_clear()
    monkeypatch.setattr(system.shutil, "which", lambda _name: "/opt/private/ffmpeg")
    monkeypatch.setattr(
        system.subprocess, "run", MagicMock(side_effect=OSError("/opt/private/ffmpeg is broken"))
    )

    first = system._binary_status(system.BINARY_CHECKS[0])
    system._binary_status(system.BINARY_CHECKS[0])

    assert first["error"] == "FFmpeg version check failed"
    # The Jobs tab polls this route, so a lasting failure is logged only once.
    assert caplog.text.count("Traceback") == 1
    assert "/opt/private/ffmpeg is broken" in caplog.text


def test_failing_torch_import_reports_a_short_error(monkeypatch, caplog):
    import builtins

    system._warn_once.cache_clear()
    real_import = builtins.__import__

    def broken(name, *args, **kwargs):
        if name == "torch":
            raise OSError("cannot load /opt/private/libtorch.so")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(system, "_module_available", lambda *names: names == ("torch",))
    monkeypatch.setattr(builtins, "__import__", broken)
    status = system._python_dependency_statuses("cpu")["torch"]

    assert (status["available"], status["error"]) == (False, "torch import failed")
    assert "/opt/private/libtorch.so" in caplog.text


def test_gpu_query_failure_is_logged_once(monkeypatch, caplog):
    system._warn_once.cache_clear()
    nvml = MagicMock()
    nvml.nvmlDeviceGetHandleByIndex.side_effect = RuntimeError("driver mismatch")
    monkeypatch.setattr(system, "pynvml", nvml)
    monkeypatch.setattr(system, "_NVML_AVAILABLE", True)

    assert system._gpu_status()["available"] is False
    assert system._gpu_status()["available"] is False
    assert caplog.text.count("Traceback") == 1
    assert "driver mismatch" in caplog.text


@pytest.fixture
def probes(monkeypatch):
    """A fake clock, a subprocess spy and a switchable set of installed tools."""
    env = SimpleNamespace(now=1000.0, installed={"ffmpeg", "exiftool", "colmap"})
    env.run = MagicMock(return_value=MagicMock(stdout="tool 1.0", stderr=""))
    monkeypatch.setattr(system.time, "monotonic", lambda: env.now)
    monkeypatch.setattr(system.subprocess, "run", env.run)
    monkeypatch.setattr(
        system.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in env.installed else None,
    )
    return env


def _versions() -> list[object]:
    return [system._binary_status(check)["version"] for check in system.BINARY_CHECKS]


def test_repeated_polls_start_no_subprocess_until_expiry(client, probes):
    assert client.get("/system/resources").status_code == 200
    probes.run.reset_mock()

    for _ in range(3):
        probes.now += 3
        assert client.get("/system/resources").status_code == 200
    probes.run.assert_not_called()

    probes.now += system.VERSION_TTL_S
    probes.run.return_value = MagicMock(stdout="tool 2.0", stderr="")
    tools = {t["key"]: t for t in client.get("/system/resources").json()["tools"]}
    assert probes.run.call_count == len(system.BINARY_CHECKS)
    assert tools["ffmpeg"]["version"] == "tool 2.0"


def test_live_usage_is_sampled_on_every_poll(client, probes):
    with patch("backend.routers.system.psutil") as mock_psutil:
        mock_psutil.virtual_memory.return_value = MagicMock(used=4e9, total=16e9)
        mock_psutil.disk_usage.return_value = MagicMock(used=1e9, total=2e9)
        mock_psutil.disk_io_counters.return_value = None
        mock_psutil.cpu_percent.side_effect = [10.0, 90.0]
        first, second = (client.get("/system/resources").json() for _ in range(2))

    assert (first["cpu_pct"], second["cpu_pct"]) == (10.0, 90.0)


def test_installed_and_removed_tools_are_noticed_at_once(probes):
    probes.installed = set()
    assert _versions() == [None, None, None]

    probes.installed = {"ffmpeg"}
    assert _versions() == ["tool 1.0", None, None]

    probes.installed = set()
    assert system._binary_status(system.BINARY_CHECKS[0])["available"] is False


@pytest.mark.parametrize(
    "failure", [OSError("broken"), subprocess.TimeoutExpired("ffmpeg", 2)]
)
def test_failed_or_hung_probe_is_retried_after_expiry(probes, failure):
    check = system.BINARY_CHECKS[0]
    probes.run.side_effect = failure
    for _ in range(3):
        assert system._binary_status(check)["error"] == "FFmpeg version check failed"
    assert probes.run.call_count == 1

    probes.run.side_effect = None
    probes.now += system.VERSION_TTL_S
    status = system._binary_status(check)
    assert (status["version"], status["error"]) == ("tool 1.0", None)


@pytest.mark.parametrize("cached", [False, True])
def test_polls_arriving_together_probe_once(probes, cached):
    check = system.BINARY_CHECKS[0]
    if cached:
        system._binary_status(check)
        probes.now += system.VERSION_TTL_S
        probes.run.reset_mock()
    entered, release = threading.Event(), threading.Event()

    def slow_probe(*_args, **_kwargs):
        entered.set()
        release.wait(timeout=5)
        return MagicMock(stdout="tool 2.0", stderr="")

    probes.run.side_effect = slow_probe
    with ThreadPoolExecutor(max_workers=4) as pool:
        first = pool.submit(system._binary_status, check)
        assert entered.wait(timeout=5)
        others = [pool.submit(system._binary_status, check) for _ in range(3)]
        if cached:
            # The previous answer is served while one poll refreshes it.
            assert [f.result(timeout=2)["version"] for f in others] == ["tool 1.0"] * 3
        release.set()
        assert first.result(timeout=5)["version"] == "tool 2.0"
        if not cached:
            assert [f.result(timeout=5)["version"] for f in others] == ["tool 2.0"] * 3

    assert probes.run.call_count == 1
