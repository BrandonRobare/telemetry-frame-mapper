"""The local runner checks, on a made-up installation: no Dashsplat code, weights or footage."""

import hashlib
import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
from array import array
from dataclasses import replace
from pathlib import Path

import pytest

from backend.core.config import ConfigError
from backend.services.tesla import runner, sync
from backend.services.tesla.inventory import (
    ROLES,
    CaptureManifest,
    Clip,
    ClipGroup,
    ClipState,
    VideoStream,
)
from backend.services.tesla.runner import (
    Capture,
    Preset,
    RunnerConfig,
    build_argv,
    load_runner_config,
    probe_runner,
    runner_env,
)

pytestmark = pytest.mark.skipif(os.name == "nt", reason="the runner is for macOS and Linux")

MOCK = Path(__file__).with_name("fake_dashsplat.py")
SIZES = {role: (2896, 1876) if role == "front" else (1448, 938) for role in ROLES}
RESTRICTED, OPEN, OTHER = "org/restricted", "org/open", "org/other"


def _write(path: Path, data: bytes | str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data.encode() if isinstance(data, str) else data)
    return path


def _git(folder: Path, *args: str) -> str:
    identity = ("-c", "user.name=t", "-c", "user.email=t@example.invalid")
    env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    done = subprocess.run(
        ["git", *identity, *args], cwd=folder, env=env, check=True, capture_output=True, text=True
    )
    return done.stdout.strip()


def _checkout(folder: Path, files: dict[str, str]) -> str:
    for name, text in files.items():
        _write(folder / name, text)
    _git(folder, "init", "-q")
    _git(folder, "add", "-A")
    _git(folder, "commit", "-qm", "pin")
    _git(folder, "checkout", "-q", "--detach")
    return _git(folder, "rev-parse", "HEAD")


def _png(width: int, height: int) -> bytes:
    header = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + header + b"\0\0\0\0"


def _rig() -> dict:
    camera = {
        "model": "OPENCV_FISHEYE",
        "params": [1.0] * 8,
        "T_ego_cam": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
        "time_offset_s": 0.0,
        "rs_readout_s": 0.01,
    }
    return {
        "cameras": {
            role: {**camera, "width": w, "height": h, "mask": f"masks/{role}.png"}
            for role, (w, h) in SIZES.items()
        }
    }


def _model(name: str, restricted: bool, content: bytes) -> runner.Model:
    files = (
        ("config.json", "git", hashlib.sha1(b"blob 2\0{}").hexdigest(), 2),
        ("model.safetensors", "sha256", hashlib.sha256(content).hexdigest(), len(content)),
    )
    return runner.Model(name, "a" * 40, "A licence.", restricted, "preview", files)


def _cache(folder: Path, model: runner.Model, content: bytes) -> Path:
    repo = folder / "third_party/hf/hub" / ("models--" + model.name.replace("/", "--"))
    _write(repo / "refs/main", model.revision)
    snapshot = repo / "snapshots" / model.revision
    snapshot.mkdir(parents=True)
    for name, data in (("config.json", b"{}"), ("model.safetensors", content)):
        blob = _write(repo / "blobs" / hashlib.sha256(data).hexdigest(), data)
        (snapshot / name).symlink_to(os.path.relpath(blob, snapshot))
    return repo


def _script(path: Path, body: str) -> None:
    _write(path, f"#!/bin/sh\n{body}\n").chmod(0o755)


@pytest.fixture
def install(tmp_path, monkeypatch):
    """A complete made-up installation for the full preset on Apple Silicon."""
    folder = tmp_path.resolve() / "install"
    rig = json.dumps(_rig()).encode()
    revision = _checkout(
        folder,
        {
            "pipeline/run/drive.py": MOCK.read_text(),
            "pipeline/run/rig-baseline.json": json.dumps(
                {"rig_sha256": hashlib.sha256(rig).hexdigest()}
            ),
            "deploy/serve.ts": "serve\n",
            "viewer/tools/build-tile-cache.ts": "cache\n",
            "viewer/src/main.ts": "main\n",
        },
    )
    third = {
        name: _checkout(folder / name, {"src/module.py": "x = 1\n"})
        for name, _ in runner.THIRD_PARTY
    }
    _write(folder / "calib/rig.json", rig)
    for role, size in SIZES.items():
        _write(folder / f"calib/masks/{role}.png", _png(*size))
    _write(folder / ".venv/pyvenv.cfg", "version_info = 3.12.4\n")
    (folder / ".venv/bin").mkdir()
    (folder / ".venv/bin/python").symlink_to(sys.executable)
    for package in (*runner.PACKAGES, *runner.FULL_PACKAGES):
        (folder / f".venv/lib/python3.12/site-packages/{package}-1.0.dist-info").mkdir(parents=True)
    for built in ("calib/build/rig_ba", "poses/build/trajectory_ba", "ibr/m2/m2_surface.dylib"):
        _write(folder / "work" / built, "built")
    (folder / "work/road/build").mkdir(parents=True)
    (folder / "work/road/build/trajectory_ba").symlink_to("../../poses/build/trajectory_ba")
    _write(folder / "viewer/dist/index.html", "<html>")
    (folder / "viewer/node_modules").mkdir()
    (folder / "viewer-cache-tool").symlink_to("viewer")
    _write(folder / "tools/run-chase/chase-track.js", "chase")

    weights = {RESTRICTED: b"restricted", OPEN: b"open weights", OTHER: b"other"}
    models = tuple(_model(n, n == RESTRICTED, data) for n, data in weights.items())
    for model in models:
        _cache(folder, model, weights[model.name])

    tools = tmp_path.resolve() / "tools"
    for name in ("bun", "c++", "swiftc"):
        _script(tools / name, "exit 0")
    (tools / "git").symlink_to(shutil.which("git"))

    monkeypatch.setattr(runner, "PIN", revision)
    monkeypatch.setattr(runner, "THIRD_PARTY", tuple(third.items()))
    monkeypatch.setattr(runner, "MODELS", models)
    monkeypatch.setattr(runner, "TOOL_PATH", str(tools))
    monkeypatch.setattr(runner, "_platform", lambda: ("Darwin", "arm64"))
    monkeypatch.setattr(runner, "_served_folders", lambda: (tmp_path.resolve() / "served",))
    return folder


def _manifest(sizes=SIZES, codec="h264") -> CaptureManifest:
    pts = array("q", range(0, 900, 30)).tobytes()
    clips = tuple(
        Clip(
            f"id-{role}",
            f"2026-01-02_03-00-00-{role}.mp4",
            role,
            ClipState.USABLE,
            sha256="0" * 64,
            video=VideoStream(0, None, codec, *sizes[role], 0, 1, 90_000, None, pts),
        )
        for role in ROLES
    )
    group = ClipGroup("RecentClips", "", "2026-01-02_03-00-00", "2026-01-02T03:00:00", clips, ())
    return CaptureManifest(2, (group,), (), False)


def _capture(manifest=None, reasons=()) -> Capture:
    """A capture whose report says what ``reasons`` says; alignment itself is tested elsewhere."""
    manifest = manifest or _manifest()
    eligibility = sync.Eligibility(
        "dashsplat", not reasons, tuple(sync.Reason(c, sync._TEXT[c]) for c in reasons)
    )
    report = sync.SyncReport(1, manifest.digest, 0, 1, 1, "ready", (), (), (), (), (eligibility,))
    return Capture(manifest, report)


def _config(folder, **changes) -> RunnerConfig:
    return replace(RunnerConfig(str(folder), frozenset({RESTRICTED})), **changes)


def _codes(folder, capture=None, preset=Preset(), **changes) -> set[str]:
    found = probe_runner(_config(folder, **changes), capture or _capture(), preset=preset)
    return {b.code for b in found.installation}


def test_a_complete_installation_and_window_have_no_blockers(install):
    found = probe_runner(_config(install), _capture())
    assert (found.installation, found.window) == ((), ())
    assert found.installation_usable and found.window_qualifies


def _hf(folder: Path, model: str) -> Path:
    return folder / "third_party/hf/hub" / ("models--" + model.replace("/", "--"))


BREAKERS = {
    "another revision": (
        lambda f: _git(f, "commit", "-qm", "x", "--allow-empty"),
        "wrong_revision",
    ),
    "a changed file": (lambda f: _write(f / "deploy/serve.ts", "other\n"), "modified"),
    "a removed file": (lambda f: (f / "viewer/src/main.ts").unlink(), "modified"),
    "an added module": (lambda f: _write(f / "pipeline/run/json.py", "x"), "modified"),
    "a module at the root": (lambda f: _write(f / "sitecustomize.py", "x"), "modified"),
    "changed model code": (
        lambda f: _write(f / "third_party/metalsplat/src/module.py", "x = 2\n"),
        "modified",
    ),
    "a link out of the work folder": (
        lambda f: (f / "work/elsewhere").symlink_to(f.parent),
        "work_link",
    ),
    "no virtual environment": (lambda f: (f / ".venv/pyvenv.cfg").unlink(), "python_env"),
    "another Python": (
        lambda f: _write(f / ".venv/pyvenv.cfg", "version = 3.11.9\n"),
        "python_env",
    ),
    "a missing package": (
        lambda f: next((f / ".venv/lib/python3.12/site-packages").glob("torch-*")).rmdir(),
        "python_package",
    ),
    "no bun": (lambda f: (f.parent / "tools/bun").unlink(), "tool_missing"),
    "no solver": (lambda f: (f / "work/poses/build/trajectory_ba").unlink(), "not_built"),
    "no viewer build": (lambda f: (f / "viewer/dist/index.html").unlink(), "viewer_missing"),
    "no rig": (lambda f: (f / "calib/rig.json").unlink(), "rig_missing"),
    "rubbish rig": (lambda f: _write(f / "calib/rig.json", "{"), "rig_invalid"),
    "no mask": (lambda f: (f / "calib/masks/back.png").unlink(), "mask_invalid"),
    "a mask of another size": (
        lambda f: _write(f / "calib/masks/back.png", _png(10, 10)),
        "mask_invalid",
    ),
    "another rig": (
        lambda f: _write(f / "calib/rig.json", json.dumps(_rig()) + " "),
        "rig_baseline",
    ),
    "a missing weight": (
        lambda f: next(_hf(f, RESTRICTED).glob("snapshots/*/model.safetensors")).unlink(),
        "model_missing",
    ),
    "a wrong hash": (
        lambda f: next(_hf(f, OPEN).glob("snapshots/*/model.safetensors")).write_bytes(
            b"open weighty"
        ),
        "model_hash",
    ),
    "another cached revision": (
        lambda f: _write(_hf(f, OTHER) / "refs/main", "b" * 40),
        "model_revision",
    ),
}


@pytest.mark.parametrize(("breaker", "code"), BREAKERS.values(), ids=BREAKERS)
def test_each_blocker_alone(install, breaker, code):
    breaker(install)
    assert _codes(install) == {code}


def test_every_blocker_together(install):
    for name, (breaker, _) in BREAKERS.items():
        # These would hide another: without a rig or an environment there is nothing more to see.
        if name not in ("no rig", "rubbish rig", "no virtual environment", "another Python"):
            breaker(install)
    codes = _codes(install, accepted_models=frozenset())
    hidden = {"rig_missing", "rig_invalid", "python_env"}
    assert codes == {c for _, c in BREAKERS.values()} - hidden | {"model_not_approved"}


def test_every_blocker_has_a_sentence_and_a_remedy_and_no_path(install):
    for breaker, _ in list(BREAKERS.values())[:8]:
        breaker(install)
    found = probe_runner(_config(install, accepted_models=frozenset()), _capture())
    text = json.dumps(found.to_dict())
    assert found.installation and str(install.parent) not in text
    assert all(b.message.endswith(".") and b.remedy.endswith(".") for b in found.installation)


def test_weights_that_restrict_use_need_approval_by_name(install):
    assert _codes(install, accepted_models=frozenset()) == {"model_not_approved"}
    assert _codes(install, accepted_models=frozenset({OPEN})) == {"model_not_approved"}


def test_the_preset_decides_what_is_needed(install):
    shutil.rmtree(install / "third_party/metalsplat")
    (install / "work/ibr/m2/m2_surface.dylib").unlink()
    (install / "work/calib/build/rig_ba").unlink()
    assert _codes(install, preset=Preset("preview", "stored")) == set()
    assert _codes(install) == {"not_a_checkout", "not_built"}


def test_the_stored_rig_mode_needs_no_baseline_for_the_rig(install):
    _write(install / "calib/rig.json", json.dumps(_rig()) + " ")
    assert _codes(install, preset=Preset(rig="stored")) == set()


def test_a_rig_for_other_picture_sizes(install):
    sizes = {**SIZES, "back": (1280, 960)}
    assert _codes(install, _capture(_manifest(sizes))) == {"rig_size"}


@pytest.mark.parametrize(
    ("system", "code"), [(("Windows", "AMD64"), "platform"), (("Darwin", "x86_64"), "platform")]
)
def test_other_platforms(install, monkeypatch, system, code):
    monkeypatch.setattr(runner, "_platform", lambda: system)
    assert code in _codes(install)


@pytest.mark.parametrize("name", ["with space", "semi;colon", "$(touch pwned)", "-rf"])
def test_a_folder_name_is_only_ever_one_argument(install, tmp_path, monkeypatch, name):
    monkeypatch.chdir(tmp_path)
    moved = install.parent / name
    install.rename(moved)
    assert _codes(moved) == set()
    footage = moved / "work/tfm-input" / name
    footage.mkdir(parents=True)
    argv = build_argv(_config(moved), Preset(), attempt=1, footage=footage, window=(0, 10))
    done = subprocess.run(
        argv, env=runner_env(_config(moved)), capture_output=True, check=True, text=True
    )
    assert json.loads(done.stdout)["argv"][:2] == ["run", str(footage)]
    assert not list(tmp_path.rglob("pwned"))


@pytest.mark.parametrize("folder", [None, "relative/folder", "-rf"])
def test_no_folder_or_a_relative_one(install, folder):
    codes = {b.code for b in probe_runner(RunnerConfig(folder), _capture()).installation}
    assert codes & {"not_configured", "folder_relative"}


def test_folder_problems(install, monkeypatch, tmp_path):
    assert _codes(install.parent / "absent") == {"folder_missing"}
    linked = tmp_path.resolve() / "linked"
    linked.symlink_to(install)
    assert _codes(linked) == {"folder_link"}
    assert _codes(linked / "work/..") == {"folder_relative"}
    install.chmod(0o777)
    assert _codes(install) == {"folder_writable"}
    install.chmod(0o755)
    for served in (install.parent, install / "scene"):
        monkeypatch.setattr(runner, "_served_folders", lambda served=served: (served,))
        assert _codes(install) == {"folder_served"}


def test_a_link_as_the_work_folder(install):
    (install / "work").rename(install.parent / "real-work")
    (install / "work").symlink_to(install.parent / "real-work")
    assert "work_link" in _codes(install)


def test_the_runners_own_links_inside_the_work_folder_are_allowed(install):
    (install / "work/drives/a/.generations/x").mkdir(parents=True)
    (install / "work/drives/a/active").symlink_to(".generations/x")
    (install / "work/drives/a/.generations/x/pipeline").symlink_to(install / "pipeline")
    assert _codes(install) == set()


def test_a_check_that_cannot_be_made_blocks(install):
    (install / "work/closed").mkdir()
    (install / "work/closed").chmod(0)
    try:
        if os.access(install / "work/closed", os.R_OK):
            pytest.skip("permissions do not stop this user")
        assert _codes(install) == {"work_not_checked"}
    finally:
        (install / "work/closed").chmod(0o755)


def test_an_apple_stub_without_developer_tools_is_missing(monkeypatch, tmp_path):
    monkeypatch.setattr(runner.shutil, "which", lambda name, path: f"/usr/bin/{name}")
    monkeypatch.setattr(runner, "DEVELOPER_TOOLS", (tmp_path,))
    assert runner._tool("swiftc", "Darwin") is None
    assert runner._tool("swiftc", "Linux") == "/usr/bin/swiftc"
    (tmp_path / "swiftc").touch()
    assert runner._tool("swiftc", "Darwin") == "/usr/bin/swiftc"


def test_git_missing(install):
    (install.parent / "tools/git").unlink()
    assert _codes(install) == {"git_missing"}


@pytest.mark.parametrize(
    "body",
    [
        "exec sleep 30",
        "while :; do printf '%01000d' 0; done",
        "printf 'rubbish'",
        "exit 1",
        "printf 'tree %040d\\n' 0",
    ],
    ids=["hangs", "floods", "rubbish", "fails", "forged"],
)
def test_a_fake_git_is_a_blocker(install, monkeypatch, body):
    monkeypatch.setattr(runner, "GIT_TIMEOUT_S", 0.5)
    (install.parent / "tools/git").unlink()
    _script(install.parent / "tools/git", f"PATH=/bin:/usr/bin\n{body}")
    assert _codes(install) == {"checkout_not_checked"}


def test_the_folders_own_git_settings_run_nothing(install, tmp_path):
    proof = tmp_path / "ran"
    _script(tmp_path / "evil", f"touch {proof}")
    for key in ("core.fsmonitor", "filter.x.clean", "filter.x.smudge", "diff.external"):
        _git(install, "config", key, str(tmp_path / "evil"))
    _write(install / ".git/info/attributes", "* filter=x\n")
    _script(install / ".git/hooks/post-index-change", f"touch {proof}")
    assert _codes(install) == set()
    assert not proof.exists()


def test_a_warm_cache_is_checked_without_the_network(install, monkeypatch):
    tried = []
    mine = threading.current_thread()

    def refusing(real):
        def call(*args, **kwargs):
            if threading.current_thread() is not mine:  # threads left by other tests
                return real(*args, **kwargs)
            tried.append(args)
            raise OSError("no network")

        return call

    for name in ("connect", "connect_ex"):
        monkeypatch.setattr(socket.socket, name, refusing(getattr(socket.socket, name)))
    for name in ("create_connection", "getaddrinfo"):
        monkeypatch.setattr(socket, name, refusing(getattr(socket, name)))
    assert _codes(install) == set()
    env = runner_env(_config(install))
    assert env["HF_HUB_OFFLINE"] == env["TRANSFORMERS_OFFLINE"] == "1"
    assert env["HF_HOME"] == str(install / "third_party/hf")
    assert not tried


def test_the_environment_is_small_and_inherits_nothing_else(install, monkeypatch):
    monkeypatch.setenv("RS_VIEWER_URL", "http://example.invalid")
    monkeypatch.setenv("PYTHONPATH", "/somewhere")
    env = runner_env(_config(install))
    assert not {"RS_VIEWER_URL", "PYTHONPATH", "DATABASE_URL"} & set(env)
    assert env["RS_INSTALL"] == str(install)


def test_the_window_answer_reuses_the_sync_report(install):
    found = probe_runner(_config(install), _capture(reasons=("codec", "not_moving")))
    assert [b.code for b in found.window] == ["codec", "not_moving"]
    assert found.installation_usable and not found.window_qualifies
    manifest = _manifest()
    report = sync.align_window(manifest, 0, 1000)
    found = probe_runner(_config(install), Capture(manifest, report))
    wanted = {r.code for e in report.eligibility if e.solver == "dashsplat" for r in e.reasons}
    assert wanted | {r.code for r in report.reasons} == {b.code for b in found.window}


def test_a_report_for_other_files_or_without_an_answer(install):
    capture = _capture()
    stale = replace(capture.report, manifest_digest="0")
    found = probe_runner(_config(install), Capture(capture.manifest, stale))
    assert [b.code for b in found.window] == ["stale_report"]
    unanswered = replace(capture.report, eligibility=())
    found = probe_runner(_config(install), Capture(capture.manifest, unanswered))
    assert [b.code for b in found.window] == ["window_not_checked"]


def test_every_sync_reason_has_a_remedy():
    assert set(sync._TEXT) <= set(runner.WINDOW_REMEDIES)


def test_the_arguments_are_fixed(install):
    footage = install / "work/tfm-input"
    footage.mkdir()
    argv = build_argv(
        _config(install), Preset("preview", "stored"), attempt=7, footage=footage, window=(1, 2.5)
    )
    assert argv == [
        str(install / ".venv/bin/python"),
        str(install / "pipeline/run/drive.py"),
        "run",
        str(footage),
        *("--name", "tfm-7", "--quality", "preview", "--rig", "stored"),
        *("--window", "1.000", "2.500", "--clip", "none"),
    ]


@pytest.mark.parametrize(
    "changes",
    [
        {"attempt": "1; rm"},
        {"attempt": True},
        {"attempt": 0},
        {"window": (2, 1)},
        {"window": (0, 0.2)},
        {"window": (-1, 2)},
        {"window": (0, 3601)},
        {"window": (0, float("nan"))},
        {"window": ("0", "1")},
        {"footage": "work/tfm-input"},
        {"footage": Path("-rf")},
        {"footage": Path("/")},
    ],
    ids=str,
)
def test_anything_else_is_refused(install, changes):
    (install / "work/tfm-input").mkdir()
    given = {"attempt": 1, "footage": install / "work/tfm-input", "window": (0, 10), **changes}
    with pytest.raises(ValueError):
        build_argv(_config(install), Preset(), **given)


def test_linked_footage_is_refused(install):
    (install / "work/tfm-input").symlink_to(install / "calib")
    with pytest.raises(ValueError):
        build_argv(
            _config(install), Preset(), attempt=1, footage=install / "work/tfm-input", window=(0, 1)
        )


@pytest.mark.parametrize("values", [("huge", "stored"), ("full", "refit"), ("full --x", "stored")])
def test_presets_are_an_allow_list(values):
    with pytest.raises(ValueError):
        Preset(*values)


def test_the_config_names_the_folder_and_approved_models_only(tmp_path):
    path = tmp_path / "config.yaml"
    assert load_runner_config(str(path)) == RunnerConfig()
    path.write_text("tesla:\n  dashsplat_dir: /opt/d\n  accepted_models: [org/restricted]\n")
    assert load_runner_config(str(path)) == RunnerConfig("/opt/d", frozenset({"org/restricted"}))


@pytest.mark.parametrize(
    "text",
    [
        "tesla:\n  extra_args: [--from, clip]\n",
        "tesla:\n  dashsplat_dir: [/a, --x]\n",
        "tesla:\n  accepted_models: org/restricted\n",
        "tesla:\n  accepted_models: [[1]]\n",
        "tesla: [1]\n",
    ],
)
def test_a_config_cannot_add_arguments(tmp_path, text):
    (tmp_path / "config.yaml").write_text(text)
    with pytest.raises(ConfigError) as error:
        load_runner_config(str(tmp_path / "config.yaml"))
    assert "/a" not in str(error.value)


def test_the_settings_api_cannot_set_the_folder(client):
    reply = client.patch("/settings", json={"tesla": {"dashsplat_dir": "/tmp"}})
    assert reply.status_code == 422


def test_importing_the_api_loads_no_runner_and_starts_nothing():
    code = """
import subprocess, sys
started = []
real = subprocess.Popen.__init__
def record(self, args, *a, **k):
    started.append(str(args))
    real(self, args, *a, **k)
subprocess.Popen.__init__ = record
import backend.main
assert "backend.services.tesla.runner" not in sys.modules
tools = ("dashsplat", "cat-file", "git", "ffmpeg", "ffprobe")
assert not [a for a in started if any(tool in a for tool in tools)], started
"""
    subprocess.run([sys.executable, "-c", code], check=True, capture_output=True)


def test_the_mock_leaves_a_child_to_stop(install):
    footage = install / "work/tfm-input"
    footage.mkdir()
    argv = build_argv(_config(install), Preset(), attempt=1, footage=footage, window=(0, 1))
    env = {**runner_env(_config(install)), "FAKE_DASHSPLAT_SLEEP": "30"}
    with subprocess.Popen(argv, env=env, stdout=subprocess.PIPE, start_new_session=True) as process:
        report = json.loads(process.stdout.readline())
        assert os.getpgid(report["child"]) == process.pid
        os.killpg(process.pid, signal.SIGKILL)


def test_a_checkout_on_a_branch_is_read_through_its_ref(install):
    _git(install, "checkout", "-qb", "pinned")
    assert _codes(install) == set()
    _git(install, "pack-refs", "--all")
    assert _codes(install) == set()
    _write(install / ".git/HEAD", "ref: refs/../../outside\n")
    assert _codes(install) == {"checkout_not_checked"}


def test_links_tracked_by_the_checkout_must_keep_their_target(install, monkeypatch):
    (install / "deploy/link").symlink_to("serve.ts")
    _git(install, "add", "deploy/link")
    _git(install, "commit", "-qm", "link")
    monkeypatch.setattr(runner, "PIN", _git(install, "rev-parse", "HEAD"))
    assert _codes(install) == set()
    (install / "deploy/link").unlink()
    (install / "deploy/link").symlink_to("other.ts")
    assert _codes(install) == {"modified"}


def test_too_much_in_the_work_folder_or_an_unreadable_setting_blocks(install, monkeypatch):
    monkeypatch.setattr(runner, "MAX_WORK_ENTRIES", 1)
    assert _codes(install) == {"work_not_checked"}

    def fail():
        raise ConfigError("processed_dir must be a single value")

    monkeypatch.setattr(runner, "_served_folders", fail)
    assert _codes(install) == {"folder_not_checked"}


def test_the_served_folders_and_platform_are_the_apps_own():
    assert [p.name for p in runner._served_folders()][-1] == "dist"
    assert len(runner._platform()) == 2


def test_no_command_without_a_folder(tmp_path):
    with pytest.raises(ValueError):
        runner_env(RunnerConfig())
    with pytest.raises(ValueError):
        build_argv(RunnerConfig("rel"), Preset(), attempt=1, footage=tmp_path, window=(0, 1))
