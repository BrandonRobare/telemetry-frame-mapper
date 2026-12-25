"""Solve where the cameras of one aligned window were, without GPS.

``stage`` writes the pictures. ``calibrate`` runs a plain COLMAP solve and takes the layout of the
cameras from it, ``solve`` gives a layout to COLMAP's rig solver, and ``check`` decides whether a
model can be believed. Reprojection error and the number of placed pictures cannot: a wrong layout
can give both and still be nonsense.

A camera's pose is from the front camera (x right, y down, z forward), as in COLMAP. The scale is
in metres only when the car's own speed is known, and unknown otherwise. Positions are never used.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path

import cv2
import numpy as np

from backend.services.colmap_capabilities import _run_colmap_help, cpu_options
from backend.services.colmap_io import qvec_to_rotmat as rotation
from backend.services.reconstruction.colmap import _step_failure
from backend.services.tesla import inventory
from backend.services.tesla.inventory import ROLES, Cancel, CaptureManifest, Clip
from backend.services.tesla.sync import Evidence, Reason, SyncReport
from backend.services.tesla.telemetry import verified

# Staging.
RATE_HZ = 4
MAX_MOMENTS = 240  # a minute at four a second
MIN_MOMENTS = 20
MIN_MOMENT_SHARE_STAGED = 0.8  # of the wanted moments, those that have every camera
MAX_WIDTH = 1448  # the width of every camera but the front one, which is scaled down to it
MIN_SPEED_SHARE = 0.95  # of the frames, with a speed, before the speed is used
MIN_PICTURE_CHANGE = 2.0  # grey levels between front pictures; only asked without a speed
STILL_SHARE = 0.45  # a pixel changing less than this share of the usual belongs to the car
MIN_MASK_AREA = 0.005
DECODE_TIMEOUT_S = 600.0
MAX_FEATURES = 4096
THREADS = 4
ATTEMPTS = 5  # both solvers start at random: some windows need another start, some never work

# Limits of the check, chosen before it saw a model. Good trial runs placed every picture under
# 1.2 px, with a step correlation of 0.995 or more and a median step error of 1 to 2 %; bad runs
# had about 0 and 50 % or more.
MIN_MOMENT_SHARE = 0.95  # moments each camera, and the largest joined group, must hold
MAX_MEDIAN_ERROR_PX = 1.5
MAX_ERROR_P90_PX = 3.0
MIN_OBSERVATIONS = 30  # median points seen by a camera's pictures
MAX_CAMERA_M = 6.0  # a car's size, from the front camera
MAX_CAMERA_OVER_PATH = 1.0  # the same without a scale: no camera further off than the drive
MAX_LAYOUT_DEG = 1.0
MAX_LAYOUT_M = 0.2
MAX_LAYOUT_OVER_PATH = 0.01
NOMINAL_YAW = {  # degrees right of forward
    "front": 0,
    "back": 180,
    "left_repeater": -142,
    "right_repeater": 142,
    "left_pillar": -70,
    "right_pillar": 70,
}
MAX_YAW_OFF_DEG = 45
FOCAL_OVER_WIDTH = (0.2, 2.0)
MAX_FOCAL_RATIO = 1.05
MAX_CENTRE_OFF = 0.1  # of the width or height
MAX_RADIAL = 1.0
MAX_TANGENTIAL = 0.1
MIN_TRAVEL_M = 15.0
MIN_TRAVEL_IN_RIGS = 3.0  # without a scale: path length over the furthest camera's offset
MIN_PARALLAX_DEG = 1.5
MAX_STEP_ERROR = 0.10  # median, of the step the car drove
MIN_CORRELATION = 0.95
MIN_SPEED_VARIATION = 0.15  # below this, steps are too alike for a correlation to mean anything

# Taking a layout from a plain solve.
AGREE_DEG = 2.0
MAJORITY = 0.6
MIN_SHARED = 10
MIN_TURN_DEG = 10.0  # driving straight says nothing about how far apart the cameras are

_OVERLAPS = (
    ("front", "left_pillar"),
    ("front", "right_pillar"),
    ("left_pillar", "left_repeater"),
    ("right_pillar", "right_repeater"),
    ("left_repeater", "back"),
    ("right_repeater", "back"),
    ("front", "left_repeater"),
    ("front", "right_repeater"),
)
_AHEAD = (*range(1, 11), 13, 17, 22, 30)  # moments matched within one camera
_NEARBY = range(-24, 25, 2)  # moments matched between two cameras

NEEDED = {  # command: options used
    "feature_extractor": (
        "database_path",
        "image_path",
        "ImageReader.mask_path",
        "ImageReader.camera_model",
        "ImageReader.single_camera_per_folder",
        "SiftExtraction.max_num_features",
        "FeatureExtraction.num_threads",
    ),
    "matches_importer": (
        "database_path",
        "match_list_path",
        "match_type",
        "FeatureMatching.num_threads",
    ),
    "mapper": (
        "database_path",
        "image_path",
        "output_path",
        "Mapper.num_threads",
        "Mapper.random_seed",
    ),
    "rig_configurator": ("database_path", "rig_config_path"),
    "global_mapper": (
        "database_path",
        "image_path",
        "output_path",
        "GlobalMapper.num_threads",
        "GlobalMapper.random_seed",
        "GlobalMapper.refine_sensor_from_rig",
    ),
    "model_converter": ("input_path", "output_path", "output_type"),
    "image_undistorter": ("image_path", "input_path", "output_path", "num_threads"),
}


class RigRefused(ValueError):
    """Why nothing was produced: every reason found, in codes and words, without paths."""

    def __init__(self, reasons: Sequence[Reason]):
        self.reasons = tuple(reasons)
        super().__init__(" ".join(r.message for r in self.reasons))


def _refuse(code: str, message: str) -> RigRefused:
    return RigRefused([Reason(code, message)])


# --- staging ----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Staged:
    path: Path
    moments: list[str]  # sync IDs, in drive order
    travelled: dict[str, float] | None  # metres by sync ID, None without a speed


def _driven(report: SyncReport, evidence: Evidence) -> dict[int, float] | None:
    """Metres driven at each front frame's time, from the car's speed."""
    samples = {c.clip_id: c.telemetry.samples for c in evidence.clips}
    frames = report.frames("front")
    speeds = []
    for clip_id, native, _ in frames:
        found = samples.get(clip_id, ())
        speed = found[native].speed_mps if native < len(found) else None
        speeds.append(np.nan if speed is None else abs(speed))
    speeds = np.array(speeds)
    known = np.isfinite(speeds)
    if not known.any() or known.mean() < MIN_SPEED_SHARE:
        return None
    times = np.array([t for *_, t in frames], dtype=float) / 1e6
    speeds = np.interp(times, times[known], speeds[known])
    metres = np.concatenate([[0.0], np.cumsum((speeds[1:] + speeds[:-1]) / 2 * np.diff(times))])
    return {t: float(m) for (*_, t), m in zip(frames, metres, strict=True)}


def _moments(report: SyncReport, roles: Sequence[str], rate_hz: float) -> list[dict]:
    """The moments to use: {role: (clip ID, native ID, time)}, only where every camera has one."""
    front = report.frames("front")
    times = np.array([t for *_, t in front])
    wanted = np.arange(report.start_us, report.end_us, 1e6 / rate_hz)
    if len(wanted) > MAX_MOMENTS:
        raise _refuse("window_too_long", "The window is too long for one solve.")
    picks = sorted({int(np.argmin(np.abs(times - t))) for t in wanted}) if len(times) else []
    others = {r: (report.pairs(r), report.frames(r)) for r in roles if r != "front"}
    out = [
        {"front": front[i], **{r: frames[pairs[i]] for r, (pairs, frames) in others.items()}}
        for i in picks
        if all(pairs[i] is not None for pairs, _ in others.values())
    ]
    if len(out) < MIN_MOMENTS or len(out) < MIN_MOMENT_SHARE_STAGED * len(picks):
        raise _refuse("too_few_moments", "Too few moments of this window have every camera.")
    return out


def _any_of(natives: list[int]) -> str:
    """An ffmpeg expression true for these frames. A flat sum of over 100 terms will not parse."""
    if len(natives) == 1:
        return f"eq(n\\,{natives[0]})"
    half = len(natives) // 2
    return f"({_any_of(natives[:half])}+{_any_of(natives[half:])})"


def _decode(
    path: Path, clip: Clip, natives: list[int], size: tuple[int, int], folder: Path, cancel: Cancel
) -> list[Path]:
    """The wanted shown frames of one clip as JPEG files, in order."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise _refuse("ffmpeg_missing", "ffmpeg is not installed.")
    argv = [
        ffmpeg,
        *("-v", "error", "-nostdin", "-noautorotate"),
        *inventory._input_argv(path),
        *("-map", f"0:{clip.video.index}"),
        *("-vf", f"select='{_any_of(natives)}',scale={size[0]}:{size[1]}:flags=area"),
        *("-fps_mode", "passthrough", "-q:v", "2", "-start_number", "0", str(folder / "%06d.jpg")),
    ]
    failed = _refuse("decode_failed", "A clip could not be decoded.")
    try:
        inventory._run(argv, cancel, DECODE_TIMEOUT_S)
    except inventory._Rejected:
        raise failed from None
    out = [folder / f"{n:06d}.jpg" for n in range(len(natives))]
    if not all(p.is_file() for p in out):
        raise failed
    return out


def _car_mask(pictures: list[Path]) -> np.ndarray:
    """255 where the picture may be matched, 0 on what never changes: the car itself."""
    count, mean, spread = 0, 0.0, 0.0
    for path in pictures:  # running mean and variance, one picture in memory at a time
        picture = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE).astype(np.float32)
        count += 1
        step = picture - mean
        mean = mean + step / count
        spread = spread + step * (picture - mean)
    deviation = cv2.GaussianBlur(np.sqrt(spread / count), (0, 0), max(1.0, picture.shape[1] / 360))
    still = (deviation < STILL_SHARE * np.median(deviation)).astype(np.uint8)
    size = max(3, picture.shape[1] // 58) | 1
    still = cv2.morphologyEx(still, cv2.MORPH_CLOSE, np.ones((size, size), np.uint8))
    _, labels, stats, _ = cv2.connectedComponentsWithStats(still)
    large = np.flatnonzero(stats[:, cv2.CC_STAT_AREA] > MIN_MASK_AREA * still.size)
    car = (np.isin(labels, large[large > 0])).astype(np.uint8)
    car = cv2.dilate(car, np.ones((size // 2 | 1, size // 2 | 1), np.uint8))
    return (1 - car) * 255


def _write_role(
    folder: Path, role: str, moments: list[dict], clips: dict, files: Mapping, cancel: Cancel
) -> None:
    out = folder / "rig" / role
    out.mkdir(parents=True)
    wanted: dict[str, dict[int, str]] = {}  # clip ID: native ID: file name
    for number, moment in enumerate(moments):
        clip_id, native, _ = moment[role]
        wanted.setdefault(clip_id, {})[native] = f"{number:06d}.jpg"
    for clip_id, names in wanted.items():
        inventory._check(cancel)
        clip = clips[clip_id]
        scale = min(1.0, MAX_WIDTH / clip.video.width)
        size = round(clip.video.width * scale), round(clip.video.height * scale)
        with tempfile.TemporaryDirectory(dir=folder) as scratch:
            with verified(files[clip_id], clip, cancel):
                natives = sorted(names)
                found = _decode(files[clip_id], clip, natives, size, Path(scratch), cancel)
            for native, picture in zip(natives, found, strict=True):
                picture.rename(out / names[native])
    pictures = sorted(out.iterdir())
    mask = _car_mask(pictures)
    (folder / "masks" / role).mkdir(parents=True)
    for picture in pictures:
        cv2.imwrite(str(folder / "masks" / role / f"{picture.name}.png"), mask)


def _pictures_change(folder: Path) -> bool:
    pictures = sorted((folder / "rig" / "front").iterdir())
    grey = [cv2.imread(str(p), cv2.IMREAD_GRAYSCALE).astype(np.float32) for p in pictures]
    changes = [np.abs(b - a).mean() for a, b in pairwise(grey)]
    return float(np.median(changes)) >= MIN_PICTURE_CHANGE


def _may_stage(manifest, report, evidence, files, roles, out: Path) -> None:
    reasons = []
    for found in report.eligibility:
        if found.solver == "visual_rig":
            reasons += found.reasons
    if evidence is None or {manifest.digest} != {report.manifest_digest, evidence.manifest_digest}:
        reasons.append(Reason("stale_window", "The window belongs to other files."))
    missing = [r for r in roles if r not in {c.role for c in report.cameras}]
    if missing or "front" not in roles or len(roles) < 2:
        named = ", ".join(missing) or "the front camera and one other"
        reasons.append(Reason("missing_camera", f"The window lacks a needed camera: {named}."))
    shown = {clip_id for c in report.cameras for clip_id, *_ in c.segments}
    if not shown <= files.keys():
        reasons.append(Reason("file_missing", "A clip's file is no longer there."))
    if out.exists():
        reasons.append(Reason("folder_exists", "The folder of another attempt is in the way."))
    if reasons:
        raise RigRefused(reasons)


def stage(
    manifest: CaptureManifest,
    report: SyncReport,
    evidence: Evidence | None,
    files: Mapping[str, Path],
    out_dir: Path,
    *,
    roles: Sequence[str] = ROLES,
    rate_hz: float = RATE_HZ,
    cancel: Cancel = lambda: False,
) -> Staged:
    """Write ``rig/<role>/<sync ID>.jpg``, masks and ``source.json`` into a new ``out_dir``.

    ``files`` comes from ``resolve_files``. The folder appears only when it is complete.
    """
    roles = [r for r in ROLES if r in roles]
    _may_stage(manifest, report, evidence, files, roles, out_dir)
    driven = _driven(report, evidence)
    moments = _moments(report, roles, rate_hz)
    start, end = (moments[i]["front"][2] for i in (0, -1))
    still = _refuse("not_moving", "The car hardly moves in this window.")
    if driven is not None and driven[end] - driven[start] < MIN_TRAVEL_M:
        raise still
    clips = {c.clip_id: c for g in manifest.groups for c in g.clips}
    building = Path(tempfile.mkdtemp(prefix=f".{out_dir.name}-", dir=out_dir.parent))
    try:
        for role in roles:
            _write_role(building, role, moments, clips, files, cancel)
        if driven is None and not _pictures_change(building):
            raise still
        rows = [
            {
                "sync_id": f"{number:06d}",
                "drive_us": moment["front"][2],
                "travelled_m": None if driven is None else driven[moment["front"][2]],
                "cameras": {
                    role: dict(zip(("clip_id", "native", "drive_us"), moment[role], strict=True))
                    for role in roles
                },
            }
            for number, moment in enumerate(moments)
        ]
        source = {
            "schema_version": 1,
            "manifest_digest": manifest.digest,
            "sync_digest": report.digest,
            "roles": roles,
            "rate_hz": rate_hz,
            "speed": "unknown" if driven is None else "car",
            "moments": rows,
        }
        (building / "source.json").write_text(json.dumps(source, indent=1), encoding="utf-8")
        inventory._check(cancel)
        if out_dir.exists():
            raise _refuse("folder_exists", "The folder of another attempt is in the way.")
        os.rename(building, out_dir)
    finally:
        shutil.rmtree(building, ignore_errors=True)
    travelled = None if driven is None else {r["sync_id"]: r["travelled_m"] for r in rows}
    return Staged(out_dir, [r["sync_id"] for r in rows], travelled)


def pairs(roles: Sequence[str], moments: Sequence[str]) -> list[tuple[str, str]]:
    """The picture pairs to match. Their number grows with the moments, not their square."""
    out = set()
    count = len(moments)

    def add(a, i, b, j):
        if 0 <= j < count:
            out.add((f"{a}/{moments[i]}.jpg", f"{b}/{moments[j]}.jpg"))

    for i in range(count):
        for role in roles:
            for k in _AHEAD:
                add(role, i, role, i + k)
        for a, b in _OVERLAPS:
            if a in roles and b in roles:
                for k in _NEARBY:
                    add(a, i, b, i + k)
    return sorted(out)


# --- reading a model ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Model:
    """A COLMAP text model with what the check needs. ``colmap_io`` reads pinhole models only."""

    cameras: dict[int, tuple[str, int, int, np.ndarray]]  # model name, width, height, parameters
    images: dict[str, tuple[np.ndarray, np.ndarray, int]]  # name: rotation, translation, camera
    points: np.ndarray  # (P, 3)
    errors: np.ndarray  # (P,) mean reprojection error in pixels
    tracks: list[list[str]]  # the pictures that see each point
    folder: Path | None = None  # where it was read from


def _lines(path: Path) -> list[str]:
    text = path.read_text(encoding="utf-8").splitlines()
    return [line for line in text if not line.startswith("#")]


def read_text_model(folder: Path) -> Model:
    cameras = {}
    for line in _lines(folder / "cameras.txt"):
        parts = line.split()
        values = np.array(parts[4:], dtype=float)
        cameras[int(parts[0])] = parts[1], int(parts[2]), int(parts[3]), values
    images, names = {}, {}
    # Two lines per picture; the second, its 2D points, may be empty.
    for line in _lines(folder / "images.txt")[::2]:
        parts = line.split()
        pose = np.array(parts[1:8], dtype=float)
        images[parts[9]] = rotation(pose[:4]), pose[4:], int(parts[8])
        names[parts[0]] = parts[9]
    points, errors, tracks = [], [], []
    for line in _lines(folder / "points3D.txt"):
        parts = line.split()
        points.append(parts[1:4])
        errors.append(parts[7])
        tracks.append([names[i] for i in parts[8::2] if i in names])
    return Model(
        cameras,
        images,
        np.array(points, dtype=float).reshape(-1, 3),
        np.array(errors, dtype=float),
        tracks,
        folder,
    )


# --- what both the layout and the check measure ------------------------------------------------


def _angle(m: np.ndarray) -> float:
    return float(np.degrees(np.arccos(np.clip((np.trace(m) - 1) / 2, -1, 1))))


def _centre(pose) -> np.ndarray:
    return -pose[0].T @ pose[1]


def _by_role(model: Model) -> dict[str, dict[str, tuple]]:
    """{role: {sync ID: pose}} of the pictures with finite poses."""
    out: dict[str, dict[str, tuple]] = {}
    for name, pose in model.images.items():
        role, _, file = name.partition("/")
        if np.isfinite(pose[0]).all() and np.isfinite(pose[1]).all():
            out.setdefault(role, {})[file.removesuffix(".jpg")] = pose
    return out


def _mean_rotation(rotations: list[np.ndarray]) -> np.ndarray:
    u, _, v = np.linalg.svd(sum(rotations))
    return u @ np.diag([1, 1, np.linalg.det(u @ v)]) @ v


def _path(front: dict, moments: Sequence[str]) -> tuple[list[str], np.ndarray]:
    """The registered front moments in order, and the length of each step between them."""
    ids = [m for m in moments if m in front]
    centres = np.array([_centre(front[m]) for m in ids]).reshape(-1, 3)
    return ids, np.linalg.norm(np.diff(centres, axis=0), axis=1)


def _direction_reason(role: str, relative: np.ndarray) -> Reason | None:
    x, _, z = relative[2]  # the camera's viewing direction, seen from the front camera
    off = (np.degrees(np.arctan2(x, z)) - NOMINAL_YAW[role] + 180) % 360 - 180
    if abs(off) <= MAX_YAW_OFF_DEG:
        return None
    return Reason("wrong_direction", f"The {role} camera looks the wrong way for where it sits.")


def _far_reason(role: str) -> Reason:
    return Reason("camera_far", f"The {role} camera is solved further away than a car is long.")


# --- the check ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class Verdict:
    accepted: bool
    reasons: tuple[Reason, ...]
    scale: float | None  # metres per model unit
    scale_source: str  # "speed" or "unknown"
    numbers: dict = field(default_factory=dict)


def _check_coverage(model: Model, roles, moments, by_role) -> list[Reason]:
    out = []
    absent = [r for r in roles if not by_role.get(r)]
    if absent:
        text = f"The largest model has no picture of: {', '.join(absent)}."
        out.append(Reason("missing_camera", text))
    wanted = set(moments)
    short = [
        r
        for r in roles
        if r not in absent and len(wanted & by_role[r].keys()) < MIN_MOMENT_SHARE * len(wanted)
    ]
    if short:
        out.append(Reason("missing_moments", f"Too many moments are missing: {', '.join(short)}."))

    parent = {name: name for name in model.images}

    def root(name):
        while parent[name] != name:
            parent[name] = name = parent[parent[name]]
        return name

    for track in model.tracks:
        for name in track[1:]:
            parent[root(name)] = root(track[0])
    groups = [root(name) for name in model.images]
    largest = max((groups.count(g) for g in set(groups)), default=0)
    if largest < MIN_MOMENT_SHARE * len(groups):
        out.append(Reason("split", "The pictures fall into groups that do not join."))
    return out


def _camera_ok(model: str, width: int, height: int, values: np.ndarray) -> bool:
    if model != "OPENCV" or len(values) != 8 or not np.isfinite(values).all():
        return False
    fx, fy, cx, cy, k1, k2, p1, p2 = values
    low, high = FOCAL_OVER_WIDTH
    return bool(
        low <= fx / width <= high
        and 1 / MAX_FOCAL_RATIO <= fy / fx <= MAX_FOCAL_RATIO
        and abs(cx / width - 0.5) <= MAX_CENTRE_OFF
        and abs(cy / height - 0.5) <= MAX_CENTRE_OFF
        and max(abs(k1), abs(k2)) <= MAX_RADIAL
        and max(abs(p1), abs(p2)) <= MAX_TANGENTIAL
    )


def _check_quality(model: Model, roles, by_role) -> list[Reason]:
    out = []
    poses = [v for pose in model.images.values() for v in pose[:2]]
    if not all(np.isfinite(v).all() for v in [*poses, model.points, model.errors]):
        out.append(Reason("invalid_numbers", "The model holds numbers that are not finite."))
    used = {pose[2] for pose in model.images.values()}
    if not all(i in model.cameras and _camera_ok(*model.cameras[i]) for i in used):
        out.append(Reason("camera_values", "A camera's focal length or distortion cannot be."))
    errors = model.errors[np.isfinite(model.errors)]
    if len(errors) and (
        np.median(errors) > MAX_MEDIAN_ERROR_PX or np.percentile(errors, 90) > MAX_ERROR_P90_PX
    ):
        out.append(Reason("residuals", "The points do not fit the pictures closely enough."))
    seen = dict.fromkeys(model.images, 0)
    for track in model.tracks:
        for name in track:
            seen[name] += 1
    few = [
        r
        for r in roles
        if by_role.get(r)
        and np.median([seen[f"{r}/{m}.jpg"] for m in by_role[r]]) < MIN_OBSERVATIONS
    ]
    if few or not len(errors):
        out.append(Reason("few_matches", "Too little was matched; the pictures may be dark."))
    return out


def _check_layout(roles, by_role, path: float, scale: float | None) -> tuple[list[Reason], float]:
    """(reasons, offset of the furthest camera in model units)."""
    out, furthest = [], 0.0
    front = by_role.get("front", {})
    for role in roles:
        shared = sorted(front.keys() & by_role.get(role, {}).keys())
        if role == "front" or not shared:
            continue
        relative = [by_role[role][m][0] @ front[m][0].T for m in shared]
        mean = _mean_rotation(relative)
        offsets = np.array(
            [front[m][0] @ (_centre(by_role[role][m]) - _centre(front[m])) for m in shared]
        )
        offset = np.median(offsets, axis=0)
        distance = float(np.linalg.norm(offset))
        furthest = max(furthest, distance)
        moved = np.percentile(np.linalg.norm(offsets - offset, axis=1), 90)
        turned = np.percentile([_angle(mean.T @ r) for r in relative], 90)
        slack = MAX_LAYOUT_OVER_PATH * path if scale is None else MAX_LAYOUT_M / scale
        if turned > MAX_LAYOUT_DEG or moved > slack + 1e-9:
            text = f"The {role} camera does not stay put on the car."
            out.append(Reason("layout_drifts", text))
        limit = MAX_CAMERA_OVER_PATH * path if scale is None else MAX_CAMERA_M / scale
        if distance > limit:
            out.append(_far_reason(role))
        out += filter(None, [_direction_reason(role, mean)])
    return out, furthest


def _parallax(model: Model, moments) -> float:
    """Median over points of the widest angle one camera saw a point across, first to last."""
    order = {m: n for n, m in enumerate(moments)}
    centres = {name: _centre(pose) for name, pose in model.images.items()}
    angles = []
    for index in range(0, len(model.points), max(1, len(model.points) // 5000)):
        seen: dict[str, list] = {}
        for name in model.tracks[index]:
            role, _, file = name.partition("/")
            seen.setdefault(role, []).append((order.get(file[:-4], 0), name))
        widest = 0.0
        for views in seen.values():
            rays = [model.points[index] - centres[name] for _, name in (min(views), max(views))]
            cos = rays[0] @ rays[1] / max(np.linalg.norm(rays[0]) * np.linalg.norm(rays[1]), 1e-12)
            widest = max(widest, float(np.degrees(np.arccos(np.clip(cos, -1, 1)))))
        angles.append(widest)
    return float(np.nan_to_num(np.median(angles))) if angles else 0.0


def _check_speed(steps: np.ndarray, driven: np.ndarray, numbers: dict) -> list[Reason]:
    """Compare the path's steps with the car's, after one scale for the whole window."""
    scaled = steps * (driven.sum() / steps.sum())
    moved = driven > 0.1
    error = float(np.median(np.abs(scaled[moved] - driven[moved]) / driven[moved]))
    numbers["step_error"] = error
    agrees = error <= MAX_STEP_ERROR
    if driven.std() > MIN_SPEED_VARIATION * driven.mean():
        correlation = float(np.corrcoef(scaled, driven)[0, 1])
        numbers["correlation"] = correlation
        agrees = agrees and correlation >= MIN_CORRELATION
    if agrees:
        return []
    return [Reason("speed_disagrees", "The solved path does not match the car's speed.")]


def check(
    models: Sequence[Model],
    moments: Sequence[str],
    travelled: Mapping[str, float] | None,
    *,
    roles: Sequence[str] = ROLES,
) -> Verdict:
    """Whether the solve can be believed. Every reason against it is returned.

    ``moments`` are the staged sync IDs and ``travelled`` the car's metres at each, if known.
    """
    source = "unknown" if travelled is None else "speed"
    if not models or not any(m.images for m in models):
        reason = Reason("no_model", "The solver built no model.")
        return Verdict(False, (reason,), None, source)
    model = max(models, key=lambda m: len(m.images))
    by_role = _by_role(model)
    reasons = _check_coverage(model, roles, moments, by_role)
    reasons += _check_quality(model, roles, by_role)

    ids, steps = _path(by_role.get("front", {}), moments)
    path = float(steps.sum())
    numbers = {"models": len(models), "pictures": len(model.images), "path_units": path}
    driven = None
    if travelled is not None and len(ids) > 1:
        driven = np.diff([travelled[m] for m in ids])
    scale = None
    if driven is not None and path > 0 and driven.sum() >= MIN_TRAVEL_M:
        scale = float(driven.sum() / path)
        numbers["path_m"] = float(driven.sum())
        reasons += _check_speed(steps, driven, numbers)

    found, furthest = _check_layout(roles, by_role, path, scale)
    reasons += found
    still = scale is None if travelled is not None else path <= MIN_TRAVEL_IN_RIGS * furthest
    if still or path <= 1e-9:
        reasons.append(Reason("not_moving", "The car did not travel far enough to be solved."))
    numbers["parallax_deg"] = _parallax(model, moments)
    if numbers["parallax_deg"] < MIN_PARALLAX_DEG:
        text = "Things were not seen from far enough apart to judge their distance."
        reasons.append(Reason("no_parallax", text))
    return Verdict(not reasons, tuple(reasons), scale, source, numbers)


# --- the layout --------------------------------------------------------------------------------


@dataclass(frozen=True)
class RigCamera:
    rotation: tuple[float, ...]  # wxyz, camera from front camera
    translation: tuple[float, ...]  # camera from front camera
    params: tuple[float, ...]  # OPENCV: fx fy cx cy k1 k2 p1 p2, at the staged size


@dataclass(frozen=True)
class Layout:
    cameras: dict[str, RigCamera]
    scale_source: str  # "speed": translations are metres; "unknown": the units of one solve


def _quaternion(m: np.ndarray) -> tuple[float, ...]:
    k = np.array(
        [
            [m[0, 0] - m[1, 1] - m[2, 2], 0, 0, 0],
            [m[0, 1] + m[1, 0], m[1, 1] - m[0, 0] - m[2, 2], 0, 0],
            [m[0, 2] + m[2, 0], m[1, 2] + m[2, 1], m[2, 2] - m[0, 0] - m[1, 1], 0],
            [m[2, 1] - m[1, 2], m[0, 2] - m[2, 0], m[1, 0] - m[0, 1], np.trace(m)],
        ]
    )
    q = np.linalg.eigh(k)[1][[3, 0, 1, 2], -1]  # eigh reads the lower triangle
    return tuple(float(v) for v in (q if q[0] >= 0 else -q))


def layout_from_model(
    model: Model,
    *,
    roles: Sequence[str] = ROLES,
    travelled: Mapping[str, float] | None = None,
) -> Layout:
    """Each camera's pose from the front one that most shared moments agree on."""
    by_role = _by_role(model)
    absent = [r for r in roles if not by_role.get(r)]
    if absent:
        raise _refuse("missing_camera", f"The solve has no picture of: {', '.join(absent)}.")
    front = by_role["front"]
    ids, steps = _path(front, sorted(front))
    if max(_angle(front[m][0] @ front[ids[0]][0].T) for m in ids) < MIN_TURN_DEG:
        raise _refuse("no_turn", "The car hardly turns, so the cameras cannot be told apart.")
    scale, source = 1.0, "unknown"
    if travelled is not None and steps.sum() > 0:
        scale = (travelled[ids[-1]] - travelled[ids[0]]) / steps.sum()
        source = "speed"

    cameras, reasons = {}, []
    for role in roles:
        shared = sorted(front.keys() & by_role[role].keys())
        relative = [by_role[role][m][0] @ front[m][0].T for m in shared]
        votes = [[_angle(a.T @ b) <= AGREE_DEG for b in relative] for a in relative]
        best = max(votes, key=sum, default=[])
        if sum(best) < max(MIN_SHARED, MAJORITY * len(shared)):
            reasons.append(Reason("no_majority", f"The moments disagree on the {role} camera."))
            continue
        agreeing = [m for m, yes in zip(shared, best, strict=True) if yes]
        mean = _mean_rotation([r for r, yes in zip(relative, best, strict=True) if yes])
        shift = scale * np.median(
            [
                by_role[role][m][1] - by_role[role][m][0] @ front[m][0].T @ front[m][1]
                for m in agreeing
            ],
            axis=0,
        )
        params = model.cameras[by_role[role][agreeing[0]][2]][3]
        if role == "front":
            mean, shift = np.eye(3), np.zeros(3)
        reasons += filter(None, [_direction_reason(role, mean)])
        if source == "speed" and np.linalg.norm(shift) > MAX_CAMERA_M:
            reasons.append(_far_reason(role))
        cameras[role] = RigCamera(
            _quaternion(mean), tuple(map(float, shift)), tuple(map(float, params))
        )
    if reasons:
        raise RigRefused(reasons)
    return Layout(cameras, source)


# One car's cameras as solved, rounded and made symmetric: degrees right of forward and downward,
# metres right of, below and ahead of the front camera, focal length over width, k1 and k2.
TYPICAL = {
    "front": (0, 0, (0.0, 0.0, 0.0), 1.264, (-0.45, 0.4)),
    "back": (180, 32, (0.0, 0.4, -2.4), 0.314, (-0.2, 0.03)),
    "left_repeater": (-142, 4, (-0.9, 0.5, 1.0), 0.715, (-0.32, 0.07)),
    "right_repeater": (142, 4, (0.9, 0.5, 1.0), 0.715, (-0.32, 0.07)),
    "left_pillar": (-70, 5, (-1.0, 0.1, -0.7), 0.694, (-0.33, 0.09)),
    "right_pillar": (70, 5, (1.0, 0.1, -0.7), 0.694, (-0.33, 0.09)),
}


def typical_layout(stage_dir: Path) -> Layout:
    """A starting point for ``solve``, which refines it and refuses what does not fit.

    It needs no solve of its own, so it also serves a window without a turn. It holds for cars
    whose cameras are roughly where this one's are.
    """
    cameras = {}
    for role in _read_source(stage_dir)[0]:
        right, down, centre, focal, bent = TYPICAL[role]
        height, width = cv2.imread(str(next((stage_dir / "rig" / role).glob("*.jpg")))).shape[:2]
        turn = cv2.Rodrigues(np.radians([0.0, -right, 0.0]))[0]
        turn = cv2.Rodrigues(np.radians([float(down), 0.0, 0.0]))[0] @ turn
        params = focal * width, focal * width, width / 2, height / 2, *bent, 0.0, 0.0
        shift = tuple(map(float, -turn @ np.array(centre)))
        cameras[role] = RigCamera(_quaternion(turn), shift, params)
    return Layout(cameras, "speed")


def rig_config(layout: Layout) -> list[dict]:
    """The layout as ``colmap rig_configurator`` reads it."""
    cameras = []
    for role, camera in sorted(layout.cameras.items(), key=lambda item: item[0] != "front"):
        entry = {"image_prefix": f"{role}/", "camera_model_name": "OPENCV"}
        entry["camera_params"] = list(camera.params)
        if role == "front":
            entry["ref_sensor"] = True
        else:
            entry["cam_from_rig_rotation"] = list(camera.rotation)
            entry["cam_from_rig_translation"] = list(camera.translation)
        cameras.append(entry)
    return [{"cameras": cameras}]


# --- running COLMAP ----------------------------------------------------------------------------


def require_colmap(*commands: str) -> None:
    """Refuse, in words, a COLMAP that lacks a command or an option used here."""
    if shutil.which("colmap") is None:
        raise _refuse("colmap_missing", "COLMAP is not installed.")
    reasons = []
    for command in commands:
        text = "\n".join(_run_colmap_help(command, "-h") or ())
        found = set(re.findall(r"--([\w.]+)", text))
        missing = [f"--{o}" for o in NEEDED[command] if o not in found]
        if missing:
            message = f"This COLMAP's {command} lacks: {', '.join(missing)}."
            reasons.append(Reason("colmap_option_missing", message))
    if reasons:
        raise RigRefused(reasons)


def _step(name: str, argv: list[str], logs: Path, cancel: Cancel) -> None:
    """One COLMAP command with its output in a log file, stopped as soon as ``cancel`` says so."""
    inventory._check(cancel)
    log = logs / f"{argv[1]}.log"
    with log.open("ab") as out:
        process = subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT
        )
        try:
            while process.poll() is None:
                inventory._check(cancel)
                time.sleep(0.05)
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
    inventory._check(cancel)
    if process.returncode:
        with log.open("rb") as stream:
            stream.seek(max(0, log.stat().st_size - 4096))
            tail = stream.read().decode(errors="replace")
        raise RuntimeError(_step_failure(name, process.returncode, tail))


def _options(**given) -> list[str]:
    return [part for name, value in given.items() for part in (f"--{name}", str(value))]


def _read_source(stage_dir: Path) -> tuple[list[str], list[str], dict[str, float] | None]:
    """(roles, sync IDs, metres travelled by sync ID if known) of a staged window."""
    source = json.loads((stage_dir / "source.json").read_text(encoding="utf-8"))
    travelled = {m["sync_id"]: m["travelled_m"] for m in source["moments"]}
    return source["roles"], list(travelled), None if None in travelled.values() else travelled


def _match(
    stage_dir: Path, run_dir: Path, layout: Layout | None, cancel: Cancel, threads: int
) -> None:
    """A new ``run_dir`` with a database of matched pictures."""
    if run_dir.exists():
        raise _refuse("folder_exists", "The folder of another attempt is in the way.")
    logs = run_dir / "logs"
    logs.mkdir(parents=True)
    roles, moments, _ = _read_source(stage_dir)
    database, matches = run_dir / "database.db", run_dir / "pairs.txt"
    matches.write_text("".join(f"{a} {b}\n" for a, b in pairs(roles, moments)), encoding="utf-8")
    extract = {
        "database_path": database,
        "image_path": stage_dir / "rig",
        "ImageReader.mask_path": stage_dir / "masks",
        "ImageReader.camera_model": "OPENCV",
        "ImageReader.single_camera_per_folder": 1,
        "SiftExtraction.max_num_features": MAX_FEATURES,
        "FeatureExtraction.num_threads": threads,
    }
    argv = ["colmap", "feature_extractor", *_options(**extract)]
    _step("feature extraction", argv + cpu_options("feature_extractor"), logs, cancel)
    if layout is not None:
        config = run_dir / "rig.json"
        config.write_text(json.dumps(rig_config(layout), indent=1), encoding="utf-8")
        given = _options(database_path=database, rig_config_path=config)
        _step("rig setup", ["colmap", "rig_configurator", *given], logs, cancel)
    match = {
        "database_path": database,
        "match_list_path": matches,
        "match_type": "pairs",
        "FeatureMatching.num_threads": threads,
    }
    argv = ["colmap", "matches_importer", *_options(**match)]
    _step("feature matching", argv + cpu_options("matches_importer"), logs, cancel)


def _map(
    stage_dir: Path, run_dir: Path, mapper: str, name: str, cancel: Cancel, **tuning
) -> list[Model]:
    """The models one mapper run builds, kept in ``<run_dir>/<name>``."""
    logs, sparse = run_dir / "logs", run_dir / name
    sparse.mkdir()
    given = _options(
        database_path=run_dir / "database.db",
        image_path=stage_dir / "rig",
        output_path=sparse,
        **tuning,
    )
    _step("bundle adjustment", ["colmap", mapper, *given], logs, cancel)
    models = []
    for folder in sorted(p for p in sparse.iterdir() if p.is_dir()):
        given = _options(input_path=folder, output_path=folder, output_type="TXT")
        _step("model conversion", ["colmap", "model_converter", *given], logs, cancel)
        models.append(read_text_model(folder))
    return models


def calibrate(
    stage_dir: Path,
    run_dir: Path,
    *,
    cancel: Cancel = lambda: False,
    threads: int = THREADS,
    attempts: int = ATTEMPTS,
) -> Layout:
    """A plain solve of a staged window, and the layout most of its moments agree on.

    Like ``solve``, it tries up to ``attempts`` seeds. The last refusal is raised if all fail.
    """
    require_colmap("feature_extractor", "matches_importer", "mapper", "model_converter")
    _match(stage_dir, run_dir, None, cancel, threads)
    roles, _, travelled = _read_source(stage_dir)
    refused = _refuse("no_model", "The solver built no model.")
    for seed in range(1, attempts + 1):
        tuning = {"Mapper.num_threads": threads, "Mapper.random_seed": seed}
        models = _map(stage_dir, run_dir, "mapper", f"sparse-{seed}", cancel, **tuning)
        if not models:
            continue
        largest = max(models, key=lambda m: len(m.images))
        try:
            return layout_from_model(largest, roles=roles, travelled=travelled)
        except RigRefused as exc:
            refused = exc
            if exc.reasons[0].code == "no_turn":  # the car's doing, not the solver's
                break
    raise refused


def solve(
    stage_dir: Path,
    layout: Layout,
    run_dir: Path,
    *,
    cancel: Cancel = lambda: False,
    threads: int = THREADS,
    attempts: int = ATTEMPTS,
) -> tuple[list[Model], Verdict]:
    """Solve a staged window with a known layout: the models and what ``check`` says of them.

    The rig solver's result depends on its random start, so up to ``attempts`` seeds are tried
    until one is accepted. If none is, the one with the fewest reasons against it comes back.
    Attempt ``n`` is kept in ``<run_dir>/sparse-<n>``.
    """
    needed = "feature_extractor", "matches_importer", "rig_configurator", "global_mapper"
    require_colmap(*needed, "model_converter")
    _match(stage_dir, run_dir, layout, cancel, threads)
    roles, moments, travelled = _read_source(stage_dir)
    tried = []
    for seed in range(1, attempts + 1):
        tuning = {
            "GlobalMapper.num_threads": threads,
            "GlobalMapper.random_seed": seed,
            "GlobalMapper.refine_sensor_from_rig": 1,
        }
        models = _map(stage_dir, run_dir, "global_mapper", f"sparse-{seed}", cancel, **tuning)
        verdict = check(models, moments, travelled, roles=roles)
        tried.append((models, verdict))
        if verdict.accepted:
            break
    return min(tried, key=lambda found: len(found[1].reasons))


def _lens(camera: tuple[str, int, int, np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
    """OpenCV's matrix and distortion. COLMAP's first pixel is centred on 0.5, OpenCV's on 0."""
    fx, fy, cx, cy, *bent = camera[3]
    return np.array([[fx, 0, cx - 0.5], [0, fy, cy - 0.5], [0, 0, 1]]), np.array(bent or [0.0] * 4)


def undistort(
    stage_dir: Path,
    model_dir: Path,
    out_dir: Path,
    *,
    cancel: Cancel = lambda: False,
    threads: int = THREADS,
) -> None:
    """A solved text model as a pinhole scene: ``images``, ``sparse`` and ``masks``.

    The camera folders and names stay as they were staged. A mask is black where the picture
    shows the car itself or where the lens saw nothing.
    """
    require_colmap("image_undistorter", "model_converter")
    if out_dir.exists():
        raise _refuse("folder_exists", "The folder of another attempt is in the way.")
    logs, sparse = out_dir / "logs", out_dir / "sparse"
    logs.mkdir(parents=True)
    given = _options(
        image_path=stage_dir / "rig", input_path=model_dir, output_path=out_dir, num_threads=threads
    )
    _step("undistortion", ["colmap", "image_undistorter", *given], logs, cancel)
    given = _options(input_path=sparse, output_path=sparse, output_type="TXT")
    _step("model conversion", ["colmap", "model_converter", *given], logs, cancel)
    bent, flat = read_text_model(model_dir), read_text_model(sparse)
    maps = {}
    for name, (_, _, number) in flat.images.items():
        inventory._check(cancel)
        source = bent.images[name][2]
        if number not in maps:
            matrix, coefficients = _lens(bent.cameras[source])
            size = flat.cameras[number][1:3]
            to = _lens(flat.cameras[number])[0]
            maps[number] = cv2.initUndistortRectifyMap(
                matrix, coefficients, None, to, size, cv2.CV_32FC1
            )
        mask = cv2.imread(str(stage_dir / "masks" / f"{name}.png"), cv2.IMREAD_GRAYSCALE)
        path = out_dir / "masks" / f"{name}.png"
        path.parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(path), cv2.remap(mask, *maps[number], cv2.INTER_NEAREST))
