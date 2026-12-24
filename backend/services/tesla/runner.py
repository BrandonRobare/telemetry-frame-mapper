"""Checks a separately installed Dashsplat and builds its command line.

Nothing here starts, installs or downloads anything of Dashsplat's. The only program run is the
system ``git``, to read the objects of the installed checkouts; everything else is read from files.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import platform
import re
import shutil
import stat
import tempfile
from collections.abc import Iterator
from dataclasses import asdict, dataclass
from pathlib import Path

from backend.core.config import ConfigError, load_config, read_config_yaml
from backend.services.tesla import inventory
from backend.services.tesla.inventory import ROLES, CaptureManifest
from backend.services.tesla.sync import SyncReport

PIN = "56c652ff96df4667009f3e7e2bb30985e1963c2f"
# Code the full preset imports from third_party, at the revisions of pipeline/cuda/setup-drive.sh.
THIRD_PARTY = (
    ("third_party/Depth-Anything-3", "3d835ec1a5802d64a8b8b15f817a1ab54809bfe4"),
    ("third_party/metalsplat", "84e8c3a433f71c107e9387d3f72a765436c11f6e"),
)
PYTHON = "3.12"
PACKAGES = (
    "numpy",
    "scipy",
    "torch",
    "torchvision",
    "av",
    "pillow",
    "opencv_python_headless",
    "transformers",
    "huggingface_hub",
    "safetensors",
)
FULL_PACKAGES = ("depth_anything_3",)
# Where the runner's tools are looked for, by the checks and by the run itself.
TOOL_PATH = os.pathsep.join(("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"))
GIT_TIMEOUT_S = 30.0
# macOS answers for these in /usr/bin even when no developer tools are installed.
_APPLE_STUBS = ("git", "c++", "swiftc")
DEVELOPER_TOOLS = (
    Path("/Library/Developer/CommandLineTools/usr/bin"),
    Path("/Applications/Xcode.app/Contents/Developer/usr/bin"),
    Path("/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin"),
)
MAX_WINDOW_S = 3600.0
MIN_WINDOW_S = 0.3  # pipeline/run/raw.py drops shorter moving spans
MAX_WORK_ENTRIES = 2_000_000
_MAX_JSON = 1024**2


@dataclass(frozen=True)
class Model:
    """One set of weights. ``files`` holds (name, hash kind, hash, bytes)."""

    name: str
    revision: str
    licence: str
    restricted: bool  # forbids or restricts a use: the operator approves it by name
    needed: str  # preview (every run), full, or linux
    files: tuple[tuple[str, str, str, int], ...]


# Revisions and licence notes: THIRD_PARTY.md and pipeline/cuda/drive_models.py at the pin. Sizes
# and hashes: the model repositories' file lists at those revisions; "git" is a git blob hash.
MODELS = (
    Model(
        "facebook/mask2former-swin-large-cityscapes-panoptic",
        "544d76fe93971ee046dacae19b6d4f6ecb5d9088",
        "Card: 'other'. Trained on Cityscapes, whose terms are non-commercial.",
        True,
        "preview",
        (
            ("config.json", "git", "b40ff91009ce80ed7e83339413bc898be1bade7c", 77_336),
            ("preprocessor_config.json", "git", "acf0e8aa105fb5c3e494f0b123c39596dcd9df4f", 537),
            (
                "model.safetensors",
                "sha256",
                "19a0c004e3e83fbff3c09af5958dc989af740a6f5ee2ba3ee5e5a421b9194ae5",
                866_121_664,
            ),
        ),
    ),
    Model(
        "google/siglip2-base-patch16-224",
        "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2",
        "Apache-2.0.",
        False,
        "linux",
        (
            ("config.json", "git", "c8cd2a20e58a738f44f267ae19f9568ff1095698", 253),
            ("preprocessor_config.json", "git", "2e52d8e8492b5c496ae04c37bfa09760469fb18b", 394),
            ("special_tokens_map.json", "git", "8d6368f7e735fbe4781bf6e956b7c6ad0586df80", 636),
            ("tokenizer_config.json", "git", "d97c5412159422c3b56fbc99076b1dcc25dd7856", 47_164),
            (
                "tokenizer.json",
                "sha256",
                "cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322",
                34_363_039,
            ),
            (
                "tokenizer.model",
                "sha256",
                "61a7b147390c64585d6c3543dd6fc636906c9af3865a5548f27f31aee1d4c8e2",
                4_241_003,
            ),
            (
                "model.safetensors",
                "sha256",
                "612923381c76ec5a9bed335d1c48827e3f2e506ac31b044b63b2031fadee6a0b",
                1_500_800_904,
            ),
        ),
    ),
    Model(
        "depth-anything/DA3-LARGE-1.1",
        "0e109ae307c5982f319a67cf6f9f99ccdc0ec97c",
        "Conflicting: the card says Apache-2.0, the authors' table CC BY-NC 4.0.",
        True,
        "full",
        (
            ("config.json", "git", "0680c064efa7a3f8fa5ff4387d7748000fffe987", 1213),
            (
                "model.safetensors",
                "sha256",
                "739905c423cf0d6ccaf9e61a8401d82ba1ac32d7f4d3ee6dca8f92b377633f64",
                1_643_843_860,
            ),
        ),
    ),
    Model(
        "depth-anything/DA3METRIC-LARGE",
        "4010e39f3634a45bc60553321fb49fb760bd594e",
        "Apache-2.0.",
        False,
        "full",
        (
            ("config.json", "git", "3f50fc09637d19fdf0998946aa383bc377de9ade", 847),
            (
                "model.safetensors",
                "sha256",
                "bbea5b0b3ee389849cffa7ddae89de064a90abd2b055fc5aa99aac68db324776",
                1_336_734_448,
            ),
        ),
    ),
)


@dataclass(frozen=True)
class RunnerConfig:
    """``tesla`` in config.yaml. Absent by default; no API writes it."""

    dashsplat_dir: str | None = None
    accepted_models: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Preset:
    """Every choice a caller has. Generated video is always off."""

    quality: str = "full"  # preview builds no standing geometry
    rig: str = "verify"  # stored skips the runner's hardware check

    def __post_init__(self):
        if self.quality not in ("preview", "full") or self.rig not in ("stored", "verify"):
            raise ValueError("unknown preset")


@dataclass(frozen=True)
class Capture:
    """The inventory of a capture and the report for the chosen window of it."""

    manifest: CaptureManifest
    report: SyncReport


@dataclass(frozen=True)
class Blocker:
    code: str
    message: str
    remedy: str


@dataclass(frozen=True)
class Capabilities:
    """Two separate answers. Holds no path, so a client may see it."""

    installation: tuple[Blocker, ...]
    window: tuple[Blocker, ...]

    @property
    def installation_usable(self) -> bool:
        return not self.installation

    @property
    def window_qualifies(self) -> bool:
        return not self.window

    def to_dict(self) -> dict:
        usable = {
            "installation_usable": self.installation_usable,
            "window_qualifies": self.window_qualifies,
        }
        return {**asdict(self), **usable}


def load_runner_config(path: str = "config.yaml") -> RunnerConfig:
    section = read_config_yaml(path).get("tesla") or {}
    if not isinstance(section, dict):
        raise ConfigError("tesla must be a mapping")
    unknown = set(section) - {"dashsplat_dir", "accepted_models"}
    if unknown:
        raise ConfigError(f"tesla.{sorted(map(str, unknown))[0]} is not a setting")
    folder = section.get("dashsplat_dir") or None
    if folder is not None and not isinstance(folder, str):
        raise ConfigError("tesla.dashsplat_dir must be a single folder")
    models = section.get("accepted_models") or []
    if not isinstance(models, list) or not all(isinstance(m, str) for m in models):
        raise ConfigError("tesla.accepted_models must be a list of model names")
    return RunnerConfig(folder, frozenset(models))


# --- the window -------------------------------------------------------------------------------

_SELECT = "Choose another window or recording."
WINDOW_REMEDIES = {
    "no_evidence": "Inspect the capture again so that its telemetry is read.",
    "no_frames": _SELECT,
    "no_front_camera": "Copy the front camera's files from the drive again, or " + _SELECT.lower(),
    "uncertain_boundary": "Choose a window that stays inside one minute of files.",
    "not_enough_evidence": "Choose a window where the car is moving and turning.",
    "clocks_disagree": _SELECT,
    "clock_drift": _SELECT,
    "window_blocked": "Resolve the other reasons shown for this window.",
    "hole_too_long": "Choose a window without the gap.",
    "one_camera": "Copy every camera's files from the drive.",
    "roles_missing": "Copy all six cameras' files, or choose minutes that have all six.",
    "codec": "Use the original H.264 files from the car.",
    "size_unknown": "This recording is from a camera set the pinned runner does not support.",
    "telemetry_missing": "Use original clips that carry telemetry, recorded while driving.",
    "front_clock": _SELECT,
    "not_moving": "Choose a window in which the car is moving.",
}


def _window(capture: Capture) -> list[Blocker]:
    """The sync report's own answer, never a second set of rules."""
    report = capture.report
    if report.manifest_digest != capture.manifest.digest:
        return [
            Blocker(
                "stale_report",
                "The window was described for other files.",
                "Inspect the capture and choose the window again.",
            )
        ]
    answer = next((e for e in report.eligibility if e.solver == "dashsplat"), None)
    if answer is not None and answer.eligible:
        return []
    reasons = (*answer.reasons, *report.reasons) if answer else ()
    found = {r.code: r.message for r in reasons}
    if not found:
        return [
            Blocker(
                "window_not_checked",
                "The window was not checked for this runner.",
                "Choose the window again.",
            )
        ]
    return [Blocker(c, m, WINDOW_REMEDIES.get(c, _SELECT)) for c, m in found.items()]


# --- the installation -------------------------------------------------------------------------


@dataclass(frozen=True)
class _Context:
    folder: Path
    config: RunnerConfig
    preset: Preset
    manifest: CaptureManifest
    system: str


def _platform() -> tuple[str, str]:
    return platform.system(), platform.machine()


def _served_folders() -> tuple[Path, ...]:
    frontend = Path(__file__).resolve().parents[3] / "frontend" / "dist"
    return Path(load_config().processed_dir), frontend


def _needed_models(preset: Preset, system: str) -> Iterator[Model]:
    wanted = {"preview"} | ({"full"} if preset.quality == "full" else set())
    wanted |= {"linux"} if system == "Linux" else set()
    return (m for m in MODELS if m.needed in wanted)


def _others_can_write(path: Path) -> bool:
    info = path.stat()
    return info.st_uid not in (os.getuid(), 0) or bool(info.st_mode & 0o022)


def _replaceable(path: Path) -> bool:
    """Whether anyone may rename things in this parent folder."""
    mode = path.stat().st_mode
    return bool(mode & 0o002) and not mode & stat.S_ISVTX


def _inside(path: Path, root: Path) -> bool:
    return Path(os.path.realpath(path)).is_relative_to(os.path.realpath(root))


_SETTING = "tesla.dashsplat_dir in config.yaml"


def _folder(value: str | None) -> Blocker | None:
    """Why the configured folder cannot be used at all, before anything in it is read."""
    if not value:
        return Blocker(
            "not_configured",
            "No Dashsplat installation is configured.",
            f"Set {_SETTING} to the folder of your installation.",
        )
    folder = Path(value)
    if not folder.is_absolute() or ".." in folder.parts:
        return Blocker(
            "folder_relative",
            "The configured folder is not a full path.",
            f"Write {_SETTING} as a full path without '..'.",
        )
    if any(inventory._is_link(p) for p in (folder, *folder.parents)):
        return Blocker(
            "folder_link",
            "The configured folder is reached through a link.",
            f"Set {_SETTING} to the real folder.",
        )
    if not folder.is_dir():
        return Blocker(
            "folder_missing",
            "The configured folder does not exist.",
            f"Correct {_SETTING}.",
        )
    own = [
        folder,
        *(folder / n for n in ("work", "scene", "pipeline", "calib", "third_party", ".venv")),
    ]
    if any(p.is_dir() and _others_can_write(p) for p in own) or any(
        _replaceable(p) for p in folder.parents
    ):
        return Blocker(
            "folder_writable",
            "Other users can write to the installation or a folder above it.",
            "Make yourself its owner and remove write access for others (chmod go-w).",
        )
    if any(_inside(folder, s) or _inside(s, folder) for s in _served_folders()):
        return Blocker(
            "folder_served",
            "The installation overlaps a folder the app serves to browsers.",
            "Move the installation out of the app's served folders.",
        )
    return None


def _check_work(ctx: _Context) -> Iterator[Blocker]:
    """The runner keeps links of its own in work/, so only links that leave it are refused."""
    work = ctx.folder / "work"
    linked = Blocker(
        "work_link",
        "The work folder is, or holds, a link that leads outside the installation.",
        "Replace the link under work/ with a real folder, or remove it.",
    )
    if inventory._is_link(work):
        yield linked
        return

    def fail(error: OSError):
        raise error

    seen = 0
    for current, folders, files in os.walk(work, onerror=fail) if work.exists() else ():
        seen += len(folders) + len(files)
        if seen > MAX_WORK_ENTRIES:
            raise OSError("too many entries")
        for name in (*folders, *files):
            path = Path(current) / name
            if inventory._is_link(path) and not _inside(path, ctx.folder):
                yield linked
                return


def _tool(name: str, system: str) -> str | None:
    found = shutil.which(name, path=TOOL_PATH)
    stub = system == "Darwin" and name in _APPLE_STUBS and found == f"/usr/bin/{name}"
    if stub and not any((folder / name).exists() for folder in DEVELOPER_TOOLS):
        return None
    return found


class _Unchecked(Exception):
    pass


def _head(repo: Path) -> str:
    """The checked-out revision, read from the files so that no repository setting applies."""
    text = (repo / ".git/HEAD").read_text()[:200].strip()
    if not text.startswith("ref: "):
        return text
    ref = text.removeprefix("ref: ")
    if not re.fullmatch(r"refs/[\w/-]+(\.[\w/-]+)*", ref):
        raise _Unchecked
    if (repo / ".git" / ref).is_file():
        return (repo / ".git" / ref).read_text()[:200].strip()
    packed = (repo / ".git/packed-refs").read_text().splitlines()
    return next((line.split()[0] for line in packed if line.endswith(f" {ref}")), "")


def _object(git: str, repo: Path, scratch: str, kind: str, name: str) -> bytes:
    """One object, verified against its name, read with our own empty git directory."""
    env = {
        "PATH": TOOL_PATH,
        "HOME": scratch,
        "GIT_DIR": scratch,
        "GIT_OBJECT_DIRECTORY": str(repo / ".git/objects"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_TERMINAL_PROMPT": "0",
    }
    argv = [git, "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false"]
    try:
        data = inventory._run(
            [*argv, "cat-file", kind, name], lambda: False, GIT_TIMEOUT_S, env=env
        )
    except inventory._Rejected:
        raise _Unchecked from None
    if hashlib.sha1(b"%s %d\0" % (kind.encode(), len(data)) + data).hexdigest() != name:
        raise _Unchecked
    return data


def _tracked(git: str, repo: Path, revision: str) -> dict[str, tuple[str, str]]:
    """path -> (mode, blob hash) of every file of the revision."""
    files: dict[str, tuple[str, str]] = {}
    with tempfile.TemporaryDirectory() as scratch:
        Path(scratch, "refs").mkdir()
        Path(scratch, "HEAD").write_text("ref: refs/heads/none\n")
        commit = _object(git, repo, scratch, "commit", revision)
        trees = [("", commit.split(b"\n", 1)[0].removeprefix(b"tree ").decode())]
        while trees:
            prefix, name = trees.pop()
            data = _object(git, repo, scratch, "tree", name)
            while data:
                header, _, data = data.partition(b"\0")
                mode, _, entry = header.decode().partition(" ")
                blob, data = data[:20].hex(), data[20:]
                if mode == "40000":
                    trees.append((f"{prefix}{entry}/", blob))
                else:
                    files[prefix + entry] = (mode, blob)
    return files


def _digest(path: Path, kind: str) -> str:
    size = path.stat().st_size
    digest = hashlib.sha1(b"blob %d\0" % size) if kind == "git" else hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024**2):
            digest.update(chunk)
    return digest.hexdigest()


def _unchanged(repo: Path, name: str, mode: str, blob: str) -> bool:
    path = repo / name
    if any(inventory._is_link(p) for p in path.parents if p.is_relative_to(repo) and p != repo):
        return False
    if mode == "120000":
        if not path.is_symlink():
            return False
        target = os.fsencode(os.readlink(path))
        return hashlib.sha1(b"blob %d\0" % len(target) + target).hexdigest() == blob
    return not path.is_symlink() and path.is_file() and _digest(path, "git") == blob


def _added(repo: Path, tracked: dict) -> bool:
    """A file that the checkout does not have, where Python or the viewer would pick it up."""
    if any(
        p.suffix in (".py", ".pyc", ".pth", ".so") and p.name not in tracked for p in repo.iterdir()
    ):
        return True
    for top in ("pipeline", "deploy", "viewer/src", "viewer/tools"):
        for current, folders, files in os.walk(repo / top):
            folders[:] = [f for f in folders if f not in ("__pycache__", "node_modules", "dist")]
            here = Path(current).relative_to(repo).as_posix()
            links = [f for f in folders if inventory._is_link(Path(current, f))]
            if any(f"{here}/{n}" not in tracked for n in (*files, *links) if n != ".DS_Store"):
                return True
    return False


def _checkout(git: str, repo: Path, revision: str, label: str, own: bool) -> Blocker | None:
    if not (repo / ".git").is_dir():
        return Blocker(
            "not_a_checkout",
            f"{label} is not a git checkout.",
            f"Clone {label} with git and check out revision {revision}.",
        )
    if _head(repo) != revision:
        return Blocker(
            "wrong_revision",
            f"{label} is at another revision.",
            f"Check out revision {revision} in {label}.",
        )
    tracked = _tracked(git, repo, revision)
    changed = not all(_unchanged(repo, n, *entry) for n, entry in tracked.items())
    if changed or (own and _added(repo, tracked)):
        return Blocker(
            "modified",
            f"{label} has changed, missing or added files.",
            f"Restore {label} to an unmodified checkout of revision {revision}.",
        )
    return None


def _check_checkouts(ctx: _Context) -> Iterator[Blocker]:
    git = _tool("git", ctx.system)
    if git is None:
        yield Blocker("git_missing", "git was not found.", "Install git.")
        return
    repos = [(ctx.folder, PIN, "Dashsplat", True)]
    if ctx.preset.quality == "full":
        repos += [(ctx.folder / n, rev, n, False) for n, rev in THIRD_PARTY]
    for repo, revision, label, own in repos:
        try:
            found = _checkout(git, repo, revision, label, own)
        except (_Unchecked, OSError, ValueError):
            found = Blocker(
                "checkout_not_checked",
                f"The revision of {label} could not be verified.",
                "Check that git works and clone it again.",
            )
        if found:
            yield found


def _check_environment(ctx: _Context) -> Iterator[Blocker]:
    config = ctx.folder / ".venv/pyvenv.cfg"
    version = None
    if config.is_file():
        version = re.search(r"^version(?:_info)?\s*=\s*(\d+\.\d+)", config.read_text(), re.M)
    if not version or version[1] != PYTHON or not (ctx.folder / ".venv/bin/python").is_file():
        yield Blocker(
            "python_env",
            f"There is no Python {PYTHON} environment in .venv.",
            f"Create .venv with Python {PYTHON} as the operator page describes.",
        )
        return
    installed = set()
    for env in (".venv", "envs/stitch"):
        packages = ctx.folder / env / "lib" / f"python{PYTHON}" / "site-packages"
        for info in packages.glob("*.dist-info"):
            installed.add(info.name.split("-")[0].lower().replace(".", "_"))
    if "opencv_python" in installed:
        installed.add("opencv_python_headless")
    wanted = PACKAGES + (FULL_PACKAGES if ctx.preset.quality == "full" else ())
    if missing := [p for p in wanted if p not in installed]:
        yield Blocker(
            "python_package",
            f"Python packages are missing: {', '.join(missing)}.",
            "Install them into .venv as the operator page describes.",
        )


def _check_tools(ctx: _Context) -> Iterator[Blocker]:
    names = ["bun", "c++"] + (["swiftc"] if ctx.system == "Darwin" else [])
    if missing := [n for n in names if _tool(n, ctx.system) is None]:
        yield Blocker(
            "tool_missing",
            f"Programs are missing: {', '.join(missing)}.",
            "Install them where Homebrew or the system puts programs (swiftc comes with the "
            "Xcode command line tools).",
        )


def _check_built(ctx: _Context) -> Iterator[Blocker]:
    built = ["work/poses/build/trajectory_ba", "work/road/build/trajectory_ba"]
    if ctx.preset.rig == "verify":
        built.append("work/calib/build/rig_ba")
    viewer = ["viewer/dist/index.html", "viewer-cache-tool/tools/build-tile-cache.ts"]
    if ctx.preset.quality == "full":
        built.append("work/ibr/m2/m2_surface.dylib")
        viewer.append("tools/run-chase/chase-track.js")

    def present(name: str) -> bool:
        path = ctx.folder / name
        return path.is_file() and _inside(path, ctx.folder)

    if missing := [n for n in built if not present(n)]:
        yield Blocker(
            "not_built",
            f"Solvers or helpers are not built: {', '.join(missing)}.",
            "Build them as the operator page describes.",
        )
    modules = (ctx.folder / "viewer/node_modules").is_dir()
    if (missing := [n for n in viewer if not present(n)]) or not modules:
        yield Blocker(
            "viewer_missing",
            f"The viewer and its tools are not built: {', '.join(missing) or 'packages'}.",
            "Build the viewer with bun as the operator page describes.",
        )


def _camera_ok(role: str, camera: dict) -> bool:
    numbers = [*camera["params"], camera["time_offset_s"], camera["rs_readout_s"]]
    numbers += [v for row in camera["T_ego_cam"] for v in row]
    return (
        all(type(camera[k]) is int and camera[k] > 0 for k in ("width", "height"))
        and camera["model"] in ("OPENCV", "OPENCV_FISHEYE")
        and len(camera["params"]) == 8
        and [len(row) for row in camera["T_ego_cam"]] == [4] * 4
        and all(type(v) in (int, float) and math.isfinite(v) for v in numbers)
        and camera["mask"] == f"masks/{role}.png"
    )


def _mask_ok(path: Path, camera: dict) -> bool:
    """The PNG header only: 8-bit grey, not interlaced, the camera's size."""
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        head = stream.read(29)
    size = camera["width"].to_bytes(4) + camera["height"].to_bytes(4)
    return head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:] == b"IHDR" + size + bytes((8, 0, 0, 0, 0))


def _read_rig(path: Path) -> tuple[dict, bytes] | None:
    with path.open("rb") as stream:
        raw = stream.read(_MAX_JSON)
    try:
        cameras = json.loads(raw)["cameras"]
        if set(cameras) == set(ROLES) and all(_camera_ok(r, c) for r, c in cameras.items()):
            return cameras, raw
    except (ValueError, KeyError, TypeError, OverflowError, RecursionError):
        pass
    return None


def _check_rig(ctx: _Context) -> Iterator[Blocker]:
    path = ctx.folder / "calib/rig.json"
    provide = "See 'The camera calibration' on the operator page."
    if not path.is_file():
        yield Blocker("rig_missing", "There is no camera calibration in calib/.", provide)
        return
    rig = _read_rig(path)
    if rig is None:
        yield Blocker("rig_invalid", "calib/rig.json is not a six-camera calibration.", provide)
        return
    cameras, raw = rig
    if not all(_mask_ok(ctx.folder / "calib" / c["mask"], c) for c in cameras.values()):
        yield Blocker("mask_invalid", "A mask is missing or does not fit its camera.", provide)
    sizes = {
        (clip.role, clip.video.width, clip.video.height)
        for group in ctx.manifest.groups
        for clip in group.clips
        if clip.video
    }
    if any((cameras[r]["width"], cameras[r]["height"]) != (w, h) for r, w, h in sizes):
        yield Blocker(
            "rig_size",
            "The calibration is for other picture sizes than this recording's.",
            "Use the calibration made for this car's cameras.",
        )
    if ctx.preset.rig == "verify":
        baseline = json.loads((ctx.folder / "pipeline/run/rig-baseline.json").read_text())
        if baseline["rig_sha256"] != hashlib.sha256(raw).hexdigest():
            yield Blocker(
                "rig_baseline",
                "The pinned runner can only verify the calibration of its author's car.",
                "Run with the rig mode 'stored', which skips the runner's hardware check, only "
                "if the calibration was made for this car.",
            )


def _model_state(model: Model, hub: Path) -> str | None:
    """Offline: the cache the runner will load from, file by file."""
    repo = hub / ("models--" + model.name.replace("/", "--"))
    snapshot = repo / "snapshots" / model.revision
    paths = [(snapshot / name, kind, value, size) for name, kind, value, size in model.files]
    if not all(p.is_file() and _inside(p, hub) for p, *_ in paths):
        return "model_missing"
    ref = repo / "refs/main"  # the runner loads by name, which resolves through this file
    if not ref.is_file() or ref.read_text()[:100].strip() != model.revision:
        return "model_revision"
    if any(p.stat().st_size != size or _digest(p, k) != v for p, k, v, size in paths):
        return "model_hash"
    return None


_MODEL_TEXT = {
    "model_missing": "is not in the cache",
    "model_revision": "is cached at another revision",
    "model_hash": "has a file that does not match its hash",
}


def _check_weights(ctx: _Context) -> Iterator[Blocker]:
    hub = ctx.folder / "third_party/hf/hub"
    for model in _needed_models(ctx.preset, ctx.system):
        if state := _model_state(model, hub):
            yield Blocker(
                state,
                f"The model {model.name} {_MODEL_TEXT[state]}.",
                f"Read its licence, then fetch revision {model.revision} from "
                f"https://huggingface.co/{model.name} into third_party/hf as the operator page "
                "describes.",
            )


def _approvals(ctx: _Context) -> list[Blocker]:
    return [
        Blocker(
            "model_not_approved",
            f"The model {m.name} restricts use and has not been approved. {m.licence}",
            f"If its terms allow your use, add {m.name} to tesla.accepted_models in config.yaml.",
        )
        for m in _needed_models(ctx.preset, ctx.system)
        if m.restricted and m.name not in ctx.config.accepted_models
    ]


_CHECKS = {
    "work": _check_work,
    "checkout": _check_checkouts,
    "environment": _check_environment,
    "tool": _check_tools,
    "build": _check_built,
    "rig": _check_rig,
    "weights": _check_weights,
}


def _not_checked(name: str) -> Blocker:
    return Blocker(
        f"{name}_not_checked",
        f"The {name} check could not be made.",
        "Make sure you can read the whole installation, then check again.",
    )


def _installation(config: RunnerConfig, capture: Capture, preset: Preset) -> list[Blocker]:
    system, machine = _platform()
    ctx = _Context(Path(config.dashsplat_dir or ""), config, preset, capture.manifest, system)
    found = _approvals(ctx)
    if (system, machine) not in (("Darwin", "arm64"), ("Linux", "x86_64")):
        return [
            *found,
            Blocker(
                "platform",
                "The pinned runner supports Apple Silicon Macs and x86-64 Linux only.",
                "Run it on one of those.",
            ),
        ]
    try:
        unusable = _folder(config.dashsplat_dir)
    except (OSError, ValueError):
        unusable = _not_checked("folder")
    if unusable:
        return [*found, unusable]
    for name, check in _CHECKS.items():
        try:
            found += check(ctx)
        except (OSError, ValueError, KeyError, TypeError):
            found.append(_not_checked(name))
    return found


def probe_runner(
    config: RunnerConfig, capture: Capture, *, preset: Preset | None = None
) -> Capabilities:
    """Whether this installation is usable, and separately whether this window qualifies."""
    installation = _installation(config, capture, preset or Preset())
    return Capabilities(tuple(installation), tuple(_window(capture)))


# --- the command ------------------------------------------------------------------------------


def _root(config: RunnerConfig) -> Path:
    folder = Path(config.dashsplat_dir or "")
    if not config.dashsplat_dir or not folder.is_absolute() or ".." in folder.parts:
        raise ValueError("tesla.dashsplat_dir must be a full path")
    return folder


def build_argv(
    config: RunnerConfig,
    preset: Preset,
    *,
    attempt: int,
    footage: Path,
    window: tuple[float, float],
) -> list[str]:
    """The run command. ``footage`` is a folder we staged; ``window`` is in front-clock seconds.

    Use it without a shell and with ``runner_env``.
    """
    folder = _root(config)
    if type(attempt) is not int or not 0 < attempt < 10**12:
        raise ValueError("the attempt number must be a positive integer")
    work = folder / "work"
    if not (
        isinstance(footage, Path)
        and footage.is_absolute()
        and ".." not in footage.parts
        and footage.is_relative_to(work)
        and footage != work
        and footage.is_dir()
        and not any(inventory._is_link(p) for p in (footage, *footage.parents))
    ):
        raise ValueError("the footage must be a real folder inside the runner's work folder")
    start, end = window
    if not (
        all(type(v) in (int, float) and math.isfinite(v) for v in window)
        and 0 <= start < end <= MAX_WINDOW_S
        and end - start >= MIN_WINDOW_S
    ):
        raise ValueError("the window is out of range")
    return [
        str(folder / ".venv/bin/python"),
        str(folder / "pipeline/run/drive.py"),
        "run",
        str(footage),
        *("--name", f"tfm-{attempt}"),
        *("--quality", preset.quality),
        *("--rig", preset.rig),
        *("--window", f"{start:.3f}", f"{end:.3f}"),
        *("--clip", "none"),
    ]


def runner_env(config: RunnerConfig) -> dict[str, str]:
    """The whole environment of a run: nothing inherited but HOME, and model loading offline."""
    folder = _root(config)
    return {
        "PATH": TOOL_PATH,
        "HOME": os.environ.get("HOME", str(folder)),
        "LANG": "en_US.UTF-8",
        "RS_INSTALL": str(folder),
        "HF_HOME": str(folder / "third_party/hf"),
        "TORCH_HOME": str(folder / "third_party/torch"),
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1",
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
