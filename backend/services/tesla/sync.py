"""Line up the cameras of one drive or event and describe a time window of it.

``collect_evidence`` reads the files. ``align_window`` only does arithmetic on the manifest and
that evidence. All times are integer microseconds, windows are half-open, and zero is the front
camera's first shown frame in the first group.

A camera's offset is ``front clip time - camera clip time`` for one moment. It is accepted when
two of these agree, at least one of them from the last two: the frame counter, the clip ends, the
telemetry values, the picture's vertical shake.
"""

from __future__ import annotations

import base64
import hashlib
import json
import shutil
from bisect import bisect_right
from collections.abc import Mapping
from dataclasses import asdict, astuple, dataclass, field, fields, replace
from datetime import datetime
from fractions import Fraction
from functools import cached_property
from itertools import pairwise
from operator import attrgetter
from pathlib import Path

import numpy as np

from backend.services.tesla import inventory
from backend.services.tesla.inventory import (
    ROLES,
    Cancel,
    CaptureError,
    CaptureManifest,
    Clip,
    ClipGroup,
    ClipState,
)
from backend.services.tesla.telemetry import (
    ClipTelemetry,
    EvidenceError,
    Sample,
    SampleStatus,
    read_telemetry,
    verified,
)

SCHEMA_VERSION = 1

# Limits, all in one place. Times are microseconds.
SEARCH_US = 5_000_000  # largest start difference looked for between two cameras
MIN_SHIFT_US = 2_000  # finest step of that search, whatever a file claims its frame rate is
MAX_CLIP_US = 3_600_000_000  # a file claiming to run longer is left out
MIN_OVERLAP = 72  # frames two cameras must share before values or motion are compared
MIN_COUNTS = 10  # counter values needed to use a counter
MAX_COUNTER_ERROR = 64  # counter differences tried around the plausible ones
# Agreement and drift, in front frame steps. Times on real recordings jitter by about a third of a
# step in blocks of a few seconds, and a file may end a frame earlier or later than its partner.
AGREE_FRAMES = 1.5  # telemetry or motion against another method; only within 1 can it answer
MAX_DRIFT_FRAMES = 0.5  # change the trend makes over one whole file
MIN_TREND_FRAMES = 0.4  # a trend smaller than this over the matched part is taken as jitter
MAX_STEP_FRAMES = 0.65  # spread of the medians; more is a lasting step or a large drift
MATCH_LIMIT = 0.3  # telemetry difference at the best shift, against the typical one
DRIFT_FRAMES = 32  # frames per median when looking for a step or drift within one file
HOLE_FACTOR = 1.75  # a step longer than this many median frame steps is a missing interval
MAX_HOLE_US = 1_000_000  # longest missing interval a solver is offered; files lose up to 0.55 s
MAX_GROUP_SPACING_S = 150  # minute files further apart than this belong to different drives
MAX_COUNTER_GAP_US = 5_000_000  # longest gap between files the counter is trusted across
MAX_WINDOW_US = 3_600_000_000  # frame times are stored as 32-bit offsets from the window start
DECODE_TIMEOUT_S = 120.0
_FILE_TIME_SLACK_US = 2_000_000  # file names are accurate to a second
_MOTION_WIDTH, _MOTION_HEIGHT = 32, 24
_DASHSPLAT_SIZES = {role: (2896, 1876) if role == "front" else (1448, 938) for role in ROLES}
_CHANNELS = (
    "speed_mps",
    "accelerator",
    "steering_deg",
    "heading_deg",
    "latitude_deg",
    "longitude_deg",
    "ax_mps2",
    "ay_mps2",
    "az_mps2",
)

_TEXT = {
    "no_evidence": "No evidence was collected, so no camera can be lined up with the front one.",
    "no_frames": "The front camera has no frame in this window.",
    "no_front_camera": "A minute in this window has no usable front camera.",
    "uncertain_boundary": (
        "The window crosses two files whose distance is only known from their names, "
        "to about a second."
    ),
    "not_enough_evidence": "Too little agrees to line up every camera.",
    "clocks_disagree": "The measurements of a camera's clock contradict each other.",
    "clock_drift": "A camera's clock moves against the front camera's within one file.",
    "window_blocked": "The cameras in this window could not all be lined up.",
    "hole_too_long": "A camera is missing for longer than a solver can bridge.",
    "one_camera": "A rig needs at least two cameras.",
    "roles_missing": "Dashsplat needs all six cameras in every minute.",
    "codec": "Dashsplat needs H.264 video.",
    "size_unknown": "The picture sizes are not the ones Dashsplat is calibrated for.",
    "telemetry_missing": "The front camera lacks a frame counter, speed or position.",
    "front_clock": "The front camera's frame counter is missing, repeats or restarts.",
    "not_moving": "The car is not moving for most of the window.",
}


class WindowError(ValueError):
    """The window is empty, reversed, too long or outside the recording."""


class SeveralDrives(CaptureError):
    pass


_SAMPLE = attrgetter(*(f.name for f in fields(Sample)))


@dataclass(frozen=True)
class ClipEvidence:
    clip_id: str
    sha256: str
    telemetry: ClipTelemetry
    # Vertical shake by native frame ID as little-endian float64, NaN where unknown.
    motion: bytes | None = field(default=None, repr=False)
    motion_problem: str | None = None

    def encode(self) -> bytes:
        """Holds positions, like the evidence itself."""
        body = {
            "clip_id": self.clip_id,
            "sha256": self.sha256,
            "problem": self.telemetry.problem,
            "samples": [_SAMPLE(sample) for sample in self.telemetry.samples],
            "motion": None if self.motion is None else _base64(self.motion),
            "motion_problem": self.motion_problem,
        }
        return json.dumps(body, separators=(",", ":")).encode()

    @classmethod
    def decode(cls, raw: bytes) -> ClipEvidence:
        body = json.loads(raw)
        samples = tuple(Sample(SampleStatus(row[0]), *row[1:]) for row in body["samples"])
        telemetry = ClipTelemetry(body["clip_id"], body["sha256"], samples, body["problem"])
        motion = None if body["motion"] is None else base64.b64decode(body["motion"])
        found = cls(body["clip_id"], body["sha256"], telemetry, motion, body["motion_problem"])
        found.__dict__["fingerprint"] = hashlib.sha256(raw).hexdigest()  # already at hand
        return found

    @cached_property
    def fingerprint(self) -> str:
        return hashlib.sha256(self.encode()).hexdigest()


@dataclass(frozen=True)
class Evidence:
    manifest_digest: str
    clips: tuple[ClipEvidence, ...]


@dataclass(frozen=True)
class Reason:
    code: str
    message: str


@dataclass(frozen=True)
class Estimate:
    method: str  # sequence, clip_end, telemetry or motion
    offset_us: int | None
    spread_us: int | None  # how precise this method is by itself
    residual_us: int | None  # this estimate minus the accepted offset
    used: bool
    reason: str


@dataclass(frozen=True)
class CameraClock:
    """``time = global_us_at_first_pts + (pts - first_pts) * time_base`` for one clip."""

    role: str
    clip_id: str
    time_base: tuple[int, int]
    first_pts: int
    global_us_at_first_pts: int | None
    offset_us: int | None
    residual_us: int | None
    method: str | None
    drift_us: int | None
    counter_difference: int | None  # this camera's counter minus the front's, at one moment
    sequence_used: bool
    dropped_frames: int | None
    telemetry: tuple[tuple[str, int], ...]
    position_present: bool
    reason: str | None
    estimates: tuple[Estimate, ...]


@dataclass(frozen=True)
class FrontSequence:
    """``sequence = anchor_sequence + (time - anchor_us) * rate``, rate in counts per second."""

    anchor_us: int
    anchor_sequence: int
    rate: tuple[int, int]


@dataclass(frozen=True)
class GroupClock:
    index: int
    placement: str  # first, counter (measured) or filename (to about a second)
    start_us: int
    sequence: FrontSequence | None
    cameras: tuple[CameraClock, ...]


@dataclass(frozen=True)
class CameraFrames:
    role: str
    # (clip ID, first native ID, end native ID, first guard ID). Guard frames, from the guard
    # ID up to the first, are only there so that a decoder can start at a keyframe.
    segments: tuple[tuple[str, int, int, int], ...]
    times: bytes = field(repr=False)  # uint32 microseconds after the window start, little-endian
    holes: tuple[tuple[int, int], ...] | None  # None: not known, the camera is not lined up


@dataclass(frozen=True)
class Eligibility:
    """Whether the window qualifies for a solver. Says nothing about what is installed."""

    solver: str
    eligible: bool
    reasons: tuple[Reason, ...]


def _base64(value: bytes) -> str:
    return base64.b64encode(value).decode()


@dataclass(frozen=True)
class SyncReport:
    schema_version: int
    manifest_digest: str
    start_us: int
    end_us: int
    duration_us: int
    status: str  # ready or blocked
    reasons: tuple[Reason, ...]
    groups: tuple[GroupClock, ...]
    cameras: tuple[CameraFrames, ...]
    # For each other camera: int32 per front frame, an index into that camera's frames or -1.
    pairing: tuple[tuple[str, bytes], ...] = field(repr=False)
    eligibility: tuple[Eligibility, ...]

    def frames(self, role: str) -> list[tuple[str, int, int]]:
        """(clip ID, native ID, time) of a camera's frames inside the window."""
        for camera in self.cameras:
            if camera.role == role:
                ids = [(c, n) for c, first, end, _ in camera.segments for n in range(first, end)]
                times = np.frombuffer(camera.times, "<u4").tolist()
                return [(c, n, self.start_us + t) for (c, n), t in zip(ids, times, strict=True)]
        return []

    def pairs(self, role: str) -> list[int | None]:
        values = np.frombuffer(dict(self.pairing)[role], "<i4").tolist()
        return [None if value < 0 else value for value in values]

    def _json(self) -> str:
        return json.dumps(asdict(self), default=_base64, sort_keys=True, separators=(",", ":"))

    @property
    def digest(self) -> str:
        return hashlib.sha256(self._json().encode()).hexdigest()

    def to_dict(self) -> dict:
        return {**json.loads(self._json()), "digest": self.digest}

    def to_json(self) -> str:
        return json.dumps(self.to_dict(), sort_keys=True, separators=(",", ":"))


# --- one clip as arrays -----------------------------------------------------------------------


@dataclass
class _Track:
    role: str
    times: np.ndarray  # microseconds after the clip's first shown frame
    seq: list  # Python integers or None; the counter may not fit in int64
    values: np.ndarray  # frames by telemetry channels, NaN where absent
    motion: np.ndarray | None
    interval: int


def _local_times(clip: Clip) -> np.ndarray:
    pts, base = clip.video.timestamps(), clip.video.time_base
    scale, divisor = base.numerator * 1_000_000, base.denominator
    return np.array([(p - pts[0]) * scale // divisor for p in pts], dtype=np.int64)


def _step(times: np.ndarray) -> int:
    return int(np.median(np.diff(times))) if len(times) > 1 else 33_333


def _track(clip: Clip, evidence: ClipEvidence | None) -> _Track:
    times = _local_times(clip)
    count = len(times)
    samples = evidence.telemetry.samples if evidence else ()
    seq, values = [None] * count, np.full((count, len(_CHANNELS)), np.nan)
    if len(samples) == count:
        seq = [s.sequence for s in samples]
        for column, name in enumerate(_CHANNELS):
            values[:, column] = [np.nan if (v := getattr(s, name)) is None else v for s in samples]
    motion = None
    if evidence and evidence.motion is not None and len(evidence.motion) == 8 * count:
        motion = np.frombuffer(evidence.motion, "<f8")
    return _Track(clip.role, times, seq, values, motion, _step(times))


# --- the four estimates: each returns (offset or None, spread, reason) ------------------------


def _counted(track: _Track) -> tuple[list[int], str | None]:
    """Frames that carry a counter, or why the counter cannot be used."""
    frames = [i for i, value in enumerate(track.seq) if value is not None]
    if len(frames) < MIN_COUNTS:
        return [], "no frame counter"
    if any(track.seq[b] <= track.seq[a] for a, b in pairwise(frames)):
        return [], "the frame counter repeats or restarts"
    return frames, None


def _counter_differences(front: _Track, cam: _Track):
    """``front time - camera time`` for frames matched by counter, in camera order: once as the
    counters claim, and once with the camera's counter moved by the constant that makes the two
    clocks most consistent. Returns (claimed, consistent, how far that one scatters, problem),
    where ``consistent`` is (differences, camera times of the matched frames).
    """
    ours, problem = _counted(front)
    theirs, other = _counted(cam)
    if problem or other:
        return None, None, None, problem or other
    base = front.seq[ours[0]]
    counts = np.array([front.seq[i] - base for i in ours], dtype=np.int64)
    near = [(i, cam.seq[i] - base) for i in theirs if abs(cam.seq[i] - base) < 2**40]
    values = np.array([v for _, v in near], dtype=np.int64)
    times = cam.times[[i for i, _ in near]]
    claimed = best = roughness = None
    end = _by_clip_end(front, cam)[0]
    at_end = np.minimum(np.searchsorted(front.times[ours], times + end), len(counts) - 1)
    usual = int(np.median(values - counts[at_end])) if len(values) else 0
    tried = {c + d for c in (0, usual) for d in range(-MAX_COUNTER_ERROR, MAX_COUNTER_ERROR + 1)}
    for shift in sorted(tried, key=abs):
        at = np.minimum(np.searchsorted(counts, values - shift), len(counts) - 1)
        same = counts[at] == values - shift
        if same.sum() < MIN_COUNTS:
            continue
        found = front.times[ours][at[same]] - times[same]
        claimed = found if shift == 0 else claimed
        # The right constant changes least from frame to frame: jitter comes in blocks and drift is
        # smooth, while a wrong one adds the unevenness of the frame steps to every frame.
        rough = np.abs(np.diff(found)).mean()
        if roughness is None or rough < roughness:
            best, roughness = (found, times[same]), rough
    scatter = None
    if best is not None:
        scatter = np.percentile(np.abs(best[0] - np.median(best[0])), 95)
    return claimed, best, scatter, "" if best is not None else "the counters do not overlap"


def _by_sequence(front: _Track, cam: _Track):
    claimed, _, scatter, problem = _counter_differences(front, cam)
    if claimed is None:
        return None, None, problem or "the counters do not overlap"
    if scatter > 1.5 * front.interval:
        return None, None, "the counter does not follow the presentation times"
    offset = int(np.median(claimed))
    return offset, int(np.median(np.abs(claimed - offset))), "the same counter values"


def _by_clip_end(front: _Track, cam: _Track):
    return int(front.times[-1] - cam.times[-1]), front.interval, "both files end together"


def _shifts(front: _Track) -> np.ndarray:
    step = max(front.interval // 4, MIN_SHIFT_US)
    reach = SEARCH_US // step * step
    return np.arange(-reach, reach + 1, step, dtype=np.int64)


def _resample(times, values, targets, reach):
    """Linear interpolation, and whether a real sample lies within ``reach`` of each target."""
    after = np.searchsorted(times, targets)
    before = times[np.clip(after - 1, 0, len(times) - 1)]
    after = times[np.clip(after, 0, len(times) - 1)]
    near = np.minimum(np.abs(targets - before), np.abs(after - targets)) <= reach
    return np.interp(targets, times, values), near


def _value_costs(front: _Track, cam: _Track, shifts: np.ndarray) -> np.ndarray | None:
    """Mean normalised difference of the telemetry values at each shift, inf without overlap."""
    total, count, wanted = np.zeros(len(shifts)), np.zeros(len(shifts)), 0
    for column in range(front.values.shape[1]):
        ours, theirs = front.values[:, column], cam.values[:, column]
        have, has = np.isfinite(ours), np.isfinite(theirs)
        if have.sum() < 2 or not has.any():
            continue
        scale = np.std(np.concatenate([ours[have], theirs[has]]))
        if not scale > 1e-9:
            continue
        wanted += int(has.sum())
        for at in range(0, len(shifts), 256):  # bounded memory
            part = slice(at, at + 256)
            targets = cam.times[has] + shifts[part, None]
            found, near = _resample(front.times[have], ours[have], targets, front.interval)
            total[part] += (np.abs(found - theirs[has]) / scale * near).sum(axis=1)
            count[part] += near.sum(axis=1)
    if not wanted:
        return None
    enough = (count >= MIN_OVERLAP) & (count >= wanted / 2)
    return np.where(enough, total / np.maximum(count, 1), np.inf)


def _by_telemetry(front: _Track, cam: _Track):
    shifts = _shifts(front)
    cost = _value_costs(front, cam, shifts)
    if cost is None or not np.isfinite(cost).any():
        return None, None, "too little changing telemetry in common"
    best = int(np.argmin(cost))
    lowest = cost[best]
    if lowest > MATCH_LIMIT * np.median(cost[np.isfinite(cost)]):
        return None, None, "no shift makes the values match"
    far = np.isfinite(cost) & (np.abs(shifts - shifts[best]) > front.interval)
    if not far.any() or cost[far].min() < 1.5 * lowest + 1e-6:
        return None, None, "the values change too little to tell shifts apart"
    low = high = best
    while low > 0 and cost[low - 1] <= 1.25 * lowest + 1e-6:
        low -= 1
    while high < len(cost) - 1 and cost[high + 1] <= 1.25 * lowest + 1e-6:
        high += 1
    if low == 0 or high == len(cost) - 1:
        return None, None, "the best shift is at the edge of the search"
    offset, spread = int(shifts[low] + shifts[high]) // 2, int(shifts[high] - shifts[low]) // 2
    return offset, spread, "the same telemetry values"


def _correlations(front: _Track, cam: _Track, shifts: np.ndarray):
    """|r| and sample count at each shift. A sign is a matter of which way a camera looks."""

    def signal(track):
        middle = (track.times[1:] + track.times[:-1]) // 2
        have = np.isfinite(track.motion[1:])
        return middle[have], track.motion[1:][have]

    (ours_t, ours), (theirs_t, theirs) = signal(front), signal(cam)
    score, samples = np.zeros(len(shifts)), np.zeros(len(shifts))
    if len(ours) < 2 or len(theirs) < 2:
        return score, samples
    for at in range(0, len(shifts), 256):
        part = slice(at, at + 256)
        found, near = _resample(theirs_t, theirs, ours_t - shifts[part, None], cam.interval)
        n = near.sum(axis=1)
        div = np.maximum(n, 1)
        x = (ours - (near @ ours / div)[:, None]) * near
        y = (found - ((found * near).sum(axis=1) / div)[:, None]) * near
        norm = np.sqrt((x * x).sum(axis=1) * (y * y).sum(axis=1))
        score[part] = np.where(norm > 1e-12, np.abs((x * y).sum(axis=1)) / (norm + 1e-12), 0)
        samples[part] = n
    return score, samples


def _by_motion(front: _Track, cam: _Track):
    if front.motion is None or cam.motion is None:
        return None, None, "no picture motion was measured"
    shifts = _shifts(front)
    score, samples = _correlations(front, cam, shifts)
    score = np.where(samples >= MIN_OVERLAP, score, 0)
    best = int(np.argmax(score))
    if score[best] < max(0.15, 5 / max(samples[best], 1) ** 0.5):
        return None, None, "the pictures' shake does not match"
    far = np.abs(shifts - shifts[best]) > 3 * front.interval
    if score[best] < 1.5 * score[far].max(initial=0) or best in (0, len(shifts) - 1):
        return None, None, "the shake has no single clear peak"
    return int(shifts[best]), int(shifts[1] - shifts[0]), "the same shake in the picture"


_METHODS = {
    "sequence": _by_sequence,
    "clip_end": _by_clip_end,
    "telemetry": _by_telemetry,
    "motion": _by_motion,
}
_INDEPENDENT = ("telemetry", "motion")
_PREFERENCE = ("telemetry", "motion", "sequence", "clip_end")


def _uncertainty(method: str, spread: int, interval: int) -> int:
    if method == "sequence":
        return interval // 2 + spread  # counters are only good to about a frame
    if method == "telemetry":
        return spread + interval // 4
    return interval // 2 if method == "motion" else interval


def _choose(found: dict, interval: int) -> tuple[str | None, str | None]:
    """(method whose offset is accepted, or why none is).

    A method up to ``AGREE_FRAMES`` from the telemetry or motion offset supports it, but only one
    within a frame of it can give the answer, however precise it claims to be.
    """
    reach = AGREE_FRAMES * interval
    offsets = {name: value[0] for name, value in found.items() if value[0] is not None}
    supported = {}
    for anchor in _INDEPENDENT:
        if anchor in offsets:
            agreeing = [n for n, o in offsets.items() if abs(o - offsets[anchor]) <= reach]
            if len(agreeing) > 1:
                supported[anchor] = agreeing
    anchors = [offsets[a] for a in supported]
    if anchors and max(anchors) - min(anchors) > reach:
        return None, "clocks_disagree"
    if not supported:
        conflict = len(offsets) > 1 and any(a in offsets for a in _INDEPENDENT)
        return None, "clocks_disagree" if conflict else "not_enough_evidence"
    answers = {
        name
        for anchor, names in supported.items()
        for name in names
        if abs(offsets[name] - offsets[anchor]) <= interval
    }
    best = min(
        answers,
        key=lambda n: (_uncertainty(n, found[n][1], interval), _PREFERENCE.index(n)),
    )
    return best, None


def _part(track: _Track, part: slice) -> _Track:
    motion = None if track.motion is None else track.motion[part]
    return _Track(
        track.role, track.times[part], track.seq[part], track.values[part], motion, track.interval
    )


def _by_quarters(front: _Track, cam: _Track, method: str) -> dict[int, int]:
    """One method's offset on each quarter of the camera's file where it is conclusive."""
    edges = np.linspace(0, len(cam.times), 5).astype(int)
    found = (_METHODS[method](front, _part(cam, slice(a, b)))[0] for a, b in pairwise(edges))
    return {quarter: offset for quarter, offset in enumerate(found) if offset is not None}


def _has_values_throughout(track: _Track) -> bool:
    have = np.flatnonzero(np.isfinite(track.values).any(axis=1))
    return len(have) > 0 and have[-1] - have[0] >= 0.9 * (len(track.times) - 1)


def _counter_drift(front: _Track, cam: _Track) -> tuple[int, bool] | None:
    """(change of the offset over the matched part, whether the clocks move apart).

    Medians of short runs are compared. A lasting step or a large drift spreads them far apart.
    A slow drift shows as a trend, taken as the median of all pairwise slopes so that blocks of
    jitter that come back do not make one; only the trend is carried over to unmatched parts.
    """
    _, matched, _, _ = _counter_differences(front, cam)
    if matched is None or len(matched[0]) < 2 * DRIFT_FRAMES:
        return None
    found, when = matched
    count = len(found) // DRIFT_FRAMES
    parts = np.array([np.median(p) for p in np.array_split(found, count)])
    middles = np.array([np.median(p) for p in np.array_split(when, count)])
    early, late = np.triu_indices(count, 1)
    slope = np.median((parts[late] - parts[early]) / np.maximum(middles[late] - middles[early], 1))
    seen = abs(slope * (middles[-1] - middles[0])) > MIN_TREND_FRAMES * front.interval
    whole = abs(slope * (cam.times[-1] - cam.times[0])) > MAX_DRIFT_FRAMES * front.interval
    stepped = parts.max() - parts.min() > MAX_STEP_FRAMES * front.interval
    return int(parts[-1] - parts[0]), bool(stepped or (seen and whole))


def _drift(front: _Track, cam: _Track) -> tuple[int | None, bool]:
    """(change of the offset from the start of the file to its end, whether it is too much)."""
    limit = MAX_DRIFT_FRAMES * front.interval
    counted = _counter_drift(front, cam)
    if counted is not None:
        if counted[1] and _has_values_throughout(front) and _has_values_throughout(cam):
            # A counter of the camera's own also looks like drift. The values can overrule it,
            # but only if every quarter of both files confirms one offset.
            found = _by_quarters(front, cam, "telemetry")
            if len(found) == 4 and max(found.values()) - min(found.values()) <= limit:
                return found[3] - found[0], False
        return counted
    # Without a counter a step inside the first or last quarter can go unseen.
    for method in _INDEPENDENT:
        found = _by_quarters(front, cam, method)
        if len(found) > 1:
            first, last = min(found), max(found)
            stretch = 3 / (last - first)  # the quarters that answered may not span the file
            spread = max(found.values()) - min(found.values())
            return found[last] - found[first], spread * stretch > front.interval
    return None, False


def _counter_difference(front: _Track, cam: _Track, offset: int) -> int | None:
    ours, problem = _counted(front)
    theirs, other = _counted(cam)
    if problem or other:
        return None
    times = front.times[ours]
    found = []
    for i in theirs:
        moment = int(cam.times[i]) + offset
        at = int(np.argmin(np.abs(times - moment)))
        if abs(int(times[at]) - moment) <= front.interval // 2:
            found.append(cam.seq[i] - front.seq[ours[at]])
    return sorted(found)[len(found) // 2] if found else None


@dataclass
class _Alignment:
    offset: int | None
    spread: int | None
    method: str | None
    reason: str | None
    drift: int | None
    estimates: tuple[Estimate, ...]


def _align(front: _Track, cam: _Track) -> _Alignment:
    found = {name: method(front, cam) for name, method in _METHODS.items()}
    method, reason = _choose(found, front.interval)
    drift, unsteady = _drift(front, cam)
    if unsteady:
        method, reason = None, "clock_drift"
    offset, spread = found[method][:2] if method else (None, None)
    estimates = []
    for name, (value, precision, why) in found.items():
        residual = None if value is None or offset is None else value - offset
        used = residual is not None and abs(residual) <= AGREE_FRAMES * front.interval
        if value is not None and not used:
            why = f"{why}, but " + ("it disagrees" if method else "it is not confirmed")
        estimates.append(Estimate(name, value, precision, residual, used, why))
    return _Alignment(offset, spread, method, reason, drift, tuple(estimates))


# --- the drive --------------------------------------------------------------------------------


def _runs(groups: tuple[ClipGroup, ...]) -> list[list[ClipGroup]]:
    """The groups of each drive or event, in time order. The one rule for what a drive is."""
    runs: list[list[ClipGroup]] = []
    place = moment = None
    for group in sorted(groups, key=lambda g: (g.folder, g.event, g.local_time)):
        before, moment = moment, datetime.fromisoformat(group.local_time)
        apart = (group.folder, group.event) != place
        if apart or (moment - before).total_seconds() > MAX_GROUP_SPACING_S:
            runs.append([])
        place = group.folder, group.event
        runs[-1].append(group)
    return runs


def split_drives(manifest: CaptureManifest) -> tuple[CaptureManifest, ...]:
    """Each drive as a manifest of its own, so with its own digest.

    Nothing that belongs to the selection as a whole goes into it: no quarantined files, and
    which cameras are missing is judged within the drive. Adding another drive changes none.
    """
    out = []
    for run in _runs(manifest.groups):
        pillars = any(c.role in inventory._PILLARS for g in run for c in g.clips)
        expected = [r for r in ROLES if pillars or r not in inventory._PILLARS]
        groups = []
        for group in run:
            present = {c.role for c in group.clips}
            missing = tuple(r for r in expected if r not in present)
            groups.append(replace(group, missing_roles=missing))
        out.append(CaptureManifest(manifest.schema_version, tuple(groups), (), False))
    return tuple(out)


@dataclass
class _Group:
    index: int
    clips: dict[str, Clip]  # usable clips by role
    tracks: dict[str, _Track]
    file_us: int  # file-name time after the first group's
    start: int = 0
    end: int = 0
    placement: str = "first"

    @property
    def front(self) -> _Track | None:
        return self.tracks.get("front")


def _drive(manifest: CaptureManifest) -> list[tuple[ClipGroup, int]]:
    """The groups of the one drive or event, with their file-name time after the first."""
    runs = _runs(manifest.groups)
    if len(runs) > 1:
        raise SeveralDrives("the selection holds more than one drive or event; select one")
    groups = runs[0] if runs else []
    moments = [datetime.fromisoformat(g.local_time) for g in groups]
    return [
        (g, int((m - moments[0]).total_seconds()) * 1_000_000)
        for g, m in zip(groups, moments, strict=True)
    ]


def _usable(group: ClipGroup) -> list[Clip]:
    out = []
    for clip in group.clips:
        if clip.state is ClipState.USABLE and clip.video and clip.sha256:
            pts = clip.video.timestamps()
            if (pts[-1] - pts[0]) * clip.video.time_base * 10**6 <= MAX_CLIP_US:
                out.append(clip)
    return out


def _rate(track: _Track, frames: list[int]) -> Fraction:
    """Counts per microsecond, from the presentation times."""
    first, last = frames[0], frames[-1]
    return Fraction(
        track.seq[last] - track.seq[first], int(track.times[last] - track.times[first]) or 1
    )


def _counter_step(before: _Track | None, after: _Track | None, file_gap: int) -> int | None:
    """Distance between two files' starts by the front counter, if it runs on across them."""
    if before is None or after is None:
        return None
    old, problem = _counted(before)
    new, other = _counted(after)
    if problem or other:
        return None
    rate, next_rate = _rate(before, old), _rate(after, new)
    if not Fraction(1, 10**6) <= rate <= Fraction(240, 10**6):
        return None
    counts = after.seq[new[0]] - before.seq[old[-1]]
    if counts <= 0 or abs(next_rate - rate) > rate / 50:
        return None
    step = int(before.times[old[-1]]) + round(counts / rate) - int(after.times[new[0]])
    hole = step - int(before.times[-1]) - before.interval
    if not -before.interval <= hole <= MAX_COUNTER_GAP_US:
        return None
    return step if abs(step - file_gap) <= _FILE_TIME_SLACK_US else None


def _load(group: _Group, proofs: Mapping[str, ClipEvidence]) -> None:
    group.tracks = {role: _track(c, proofs.get(c.clip_id)) for role, c in group.clips.items()}


def _timeline(
    manifest: CaptureManifest,
    proofs: Mapping[str, ClipEvidence],
    known: Alignments | None = None,
) -> list[_Group]:
    """Each group and where it starts. With ``known`` places, no track is loaded."""
    groups = [
        _Group(index, {c.role: c for c in _usable(group)}, {}, file_us)
        for index, (group, file_us) in enumerate(_drive(manifest))
    ]
    if known is not None:
        for group, placed in zip(groups, known.groups, strict=True):
            group.start, group.end, group.placement = placed.start, placed.end, placed.placement
        return groups
    for group in groups:
        _load(group, proofs)
        anchor = [group.front] if group.front else list(group.tracks.values())
        length = max((int(t.times[-1]) + t.interval for t in anchor), default=0)
        if group.index:
            before = groups[group.index - 1]
            gap = group.file_us - before.file_us
            step = _counter_step(before.front, group.front, gap)
            group.placement = "filename" if step is None else "counter"
            group.start = before.start + gap if step is None else before.start + step
            if step is None:
                group.start = max(group.start, before.end)
        group.end = group.start + length
    return groups


_STALE = "the evidence belongs to other files; collect it again"


def _proofs(manifest: CaptureManifest, evidence: Evidence | None) -> dict[str, ClipEvidence]:
    if evidence is None:
        return {}
    stale = EvidenceError(_STALE)
    if evidence.manifest_digest != manifest.digest:
        raise stale
    hashes = {c.clip_id: c.sha256 for g in manifest.groups for c in g.clips}
    if any(hashes.get(c.clip_id) != c.sha256 for c in evidence.clips):
        raise stale
    return {c.clip_id: c for c in evidence.clips}


# --- alignments kept for later windows ---------------------------------------------------------


@dataclass(frozen=True)
class GroupAlignment:
    start: int
    end: int
    placement: str
    cameras: dict[str, _Alignment]


@dataclass(frozen=True)
class Alignments:
    """Every group of one drive lined up once, and what evidence that was."""

    manifest_digest: str
    clips: dict[str, str]  # clip ID -> fingerprint of its evidence
    groups: tuple[GroupAlignment, ...]

    def to_json(self) -> dict:
        groups = [
            [g.start, g.end, g.placement, {role: astuple(a) for role, a in g.cameras.items()}]
            for g in self.groups
        ]
        return {"manifest_digest": self.manifest_digest, "clips": self.clips, "groups": groups}

    @classmethod
    def from_json(cls, data: dict) -> Alignments:
        groups = tuple(
            GroupAlignment(
                start,
                end,
                placement,
                {
                    role: _Alignment(*a[:5], tuple(Estimate(*e) for e in a[5]))
                    for role, a in cameras.items()
                },
            )
            for start, end, placement, cameras in data["groups"]
        )
        return cls(data["manifest_digest"], data["clips"], groups)


def align_groups(
    manifest: CaptureManifest, evidence: Evidence, *, cancel: Cancel = lambda: False
) -> tuple[Alignments, tuple[GroupClock, ...]]:
    """Line up every group of the drive, and describe each one's cameras."""
    proofs = _proofs(manifest, evidence)
    placed, clocks = [], []
    for group in _timeline(manifest, proofs):
        inventory._check(cancel)
        found = _align_group(group)
        placed.append(GroupAlignment(group.start, group.end, group.placement, found))
        clocks.append(_group_clock(group, found, proofs))
    prints = {clip_id: proof.fingerprint for clip_id, proof in proofs.items()}
    return Alignments(manifest.digest, prints, tuple(placed)), tuple(clocks)


# --- the window -------------------------------------------------------------------------------


def _check_window(start_us: int, end_us: int, duration: int) -> None:
    if not all(type(v) is int for v in (start_us, end_us)):
        raise WindowError("the window is given in whole microseconds")
    if not 0 <= start_us < end_us <= duration:
        raise WindowError("the window is empty, reversed or outside the recording")
    if end_us - start_us > MAX_WINDOW_US:
        raise WindowError("the window is longer than an hour")


def _align_group(group: _Group) -> dict[str, _Alignment]:
    if group.front is None:
        return {}
    out = {"front": _Alignment(0, 0, "reference", None, 0, ())}
    for role, track in group.tracks.items():
        if role != "front":
            out[role] = _align(group.front, track)
    return out


def _keyframe(clip: Clip, native: int) -> int:
    keys = clip.video.keyframes
    at = bisect_right(keys, native)
    return keys[at - 1] if at else 0


def _every_frame(role: str, groups: list[_Group], alignments: dict) -> list[tuple]:
    """(time, clip, native ID, spread) of a camera's placeable frames, in time order."""
    out = []
    for group in groups:
        found = alignments[group.index].get(role)
        if found and found.offset is not None:
            times = (group.tracks[role].times + group.start + found.offset).tolist()
            clip = group.clips[role]
            out += [(t, clip, n, found.spread) for n, t in enumerate(times)]
    return sorted(out, key=lambda row: (row[0], row[1].clip_id, row[2]))


def _camera_frames(role, rows, start, end, interval, known) -> CameraFrames:
    segments: list[list] = []
    for _, clip, native, _ in rows:
        if segments and segments[-1][0] == clip.clip_id and segments[-1][2] == native:
            segments[-1][2] += 1
        else:
            segments.append([clip.clip_id, native, native + 1, _keyframe(clip, native)])
    times = [row[0] for row in rows]
    holes = None
    if known:
        limit = HOLE_FACTOR * interval
        edges = [start - interval, *times, end]
        holes = tuple(
            (a + interval, b) for a, b in pairwise(edges) if b - a > limit and b > a + interval
        )
    packed = np.array([t - start for t in times], dtype="<u4").tobytes()
    return CameraFrames(role, tuple(map(tuple, segments)), packed, holes)


def _pair(front_times: list[int], rows: list[tuple], start: int, end: int, half: int) -> bytes:
    """Each front frame's nearest frame of one camera, over all of it, if it is in the window."""
    out = np.full(len(front_times), -1, dtype="<i4")
    if rows and front_times:
        times = np.array([row[0] for row in rows], dtype=np.int64)
        spreads = np.array([row[3] for row in rows], dtype=np.int64)
        wanted = np.array(front_times, dtype=np.int64)
        after = np.clip(np.searchsorted(times, wanted), 0, len(times) - 1)
        before = np.clip(after - 1, 0, len(times) - 1)
        nearest = np.where(wanted - times[before] <= times[after] - wanted, before, after)
        close = np.abs(times[nearest] - wanted) <= half + spreads[nearest]
        inside = (times[nearest] >= start) & (times[nearest] < end)
        first_inside = int(np.searchsorted(times, start))
        out = np.where(close & inside, nearest - first_inside, -1).astype("<i4")
    return out.tobytes()


def _front_sequence(group: _Group) -> FrontSequence | None:
    if group.front is None:
        return None
    frames, problem = _counted(group.front)
    if problem:
        return None
    rate = _rate(group.front, frames) * 1_000_000
    return FrontSequence(
        group.start + int(group.front.times[frames[0]]),
        group.front.seq[frames[0]],
        (rate.numerator, rate.denominator),
    )


def _camera_clock(
    group: _Group, role: str, found: _Alignment | None, proof: ClipEvidence | None
) -> CameraClock:
    clip, track = group.clips[role], group.tracks[role]
    found = found or _Alignment(None, None, None, "no_front_camera", None, ())
    frames, problem = _counted(track)
    sequence = next((e for e in found.estimates if e.method == "sequence"), None)
    dropped = None
    if not problem and (role == "front" or (sequence and sequence.offset_us is not None)):
        dropped = sum(track.seq[b] - track.seq[a] - 1 for a, b in pairwise(frames) if b == a + 1)
    difference = None
    if role != "front" and found.offset is not None:
        difference = _counter_difference(group.front, track, found.offset)
    base = clip.video.time_base
    return CameraClock(
        role=role,
        clip_id=clip.clip_id,
        time_base=(base.numerator, base.denominator),
        first_pts=clip.video.timestamps()[0],
        global_us_at_first_pts=None if found.offset is None else group.start + found.offset,
        offset_us=found.offset,
        residual_us=found.spread,
        method=found.method,
        drift_us=found.drift,
        counter_difference=difference,
        sequence_used=bool(sequence and sequence.used),
        dropped_frames=dropped,
        telemetry=tuple(proof.telemetry.counts().items()) if proof else (),
        position_present=bool(proof and proof.telemetry.position_present),
        reason=found.reason,
        estimates=found.estimates,
    )


def _group_clock(
    group: _Group, found: dict[str, _Alignment], proofs: Mapping[str, ClipEvidence]
) -> GroupClock:
    cameras = tuple(
        _camera_clock(group, r, found.get(r), proofs.get(group.clips[r].clip_id))
        for r in ROLES
        if r in group.clips
    )
    return GroupClock(group.index, group.placement, group.start, _front_sequence(group), cameras)


def _crosses_guess(groups: list[_Group], start: int, end: int) -> bool:
    """Whether the window reaches over a boundary that is only known from file names."""
    return any(
        after.placement == "filename" and start < after.start and end > before.end
        for before, after in pairwise(groups)
    )


def _touched(groups: list[_Group], start: int, end: int) -> tuple[list[_Group], list[_Group]]:
    """The groups the window covers, and those whose frames it may hold."""
    touched = [g for g in groups if g.start < end and g.end > start]
    # A neighbour joined by the counter may hold frames of this window from another camera.
    near = {g.index for g in touched}
    near |= {i - 1 for i in near if i and groups[i].placement == "counter"}
    near |= {g.index for g in groups if g.index - 1 in near and g.placement == "counter"}
    return touched, [groups[i] for i in sorted(near)]


def _window_reasons(groups, touched, alignments, front_times, evidence, start, end) -> list[str]:
    codes = []
    if evidence is None:
        codes.append("no_evidence")
    if not front_times:
        codes.append("no_frames")
    if any(g.front is None for g in touched):
        codes.append("no_front_camera")
    if _crosses_guess(groups, start, end):
        codes.append("uncertain_boundary")
    codes += [a.reason for g in touched for a in alignments[g.index].values() if a.reason]
    return list(dict.fromkeys(codes))


def reason_text(camera: dict) -> str | None:
    """In words why a stored camera clock is not lined up."""
    return _TEXT.get(camera["reason"])


def _reasons(codes) -> tuple[Reason, ...]:
    return tuple(Reason(code, _TEXT[code]) for code in codes)


def _front_clock_ok(touched: list[_Group]) -> bool:
    last = None
    for group in touched:
        if group.front is None:
            return False
        frames, problem = _counted(group.front)
        if problem or not 10 <= _rate(group.front, frames) * 10**6 <= 70:
            return False
        if last is not None and group.front.seq[frames[0]] <= last:
            return False
        last = group.front.seq[frames[-1]]
    return True


def _has_telemetry(group: _Group, proofs) -> bool:
    clip = group.clips.get("front")
    proof = proofs.get(clip.clip_id) if clip else None
    samples = proof.telemetry.samples if proof else ()
    full = [s for s in samples if None not in (s.sequence, s.speed_mps, s.latitude_deg)]
    return len(full) >= 2


def _moving(touched: list[_Group], proofs, start: int, end: int) -> bool:
    moving = total = 0
    for group in touched:
        clip = group.clips.get("front")
        if not clip:
            continue
        proof = proofs.get(clip.clip_id)
        samples = proof.telemetry.samples if proof else ()
        for native, local in enumerate(group.front.times.tolist()):
            if start <= group.start + local < end:
                total += 1
                speed = samples[native].speed_mps if native < len(samples) else None
                moving += speed is not None and abs(speed) >= 0.1
    return 2 * moving >= total > 0


def _dashsplat(touched: list[_Group], proofs, start: int, end: int) -> list[str]:
    """What the runner at the pinned revision requires of its input."""
    clips = [(role, clip) for g in touched for role, clip in g.clips.items()]
    codes = []
    if any(set(g.clips) != set(ROLES) for g in touched):
        codes.append("roles_missing")
    if any(clip.video.codec != "h264" for _, clip in clips):
        codes.append("codec")
    if any((c.video.width, c.video.height) != _DASHSPLAT_SIZES[role] for role, c in clips):
        codes.append("size_unknown")
    if not all(_has_telemetry(g, proofs) for g in touched):
        codes.append("telemetry_missing")
    if not _front_clock_ok(touched):
        codes.append("front_clock")
    if not _moving(touched, proofs, start, end):
        codes.append("not_moving")
    return codes


def _eligibility(touched, proofs, cameras, blocked, start, end) -> tuple[Eligibility, ...]:
    shared = ["window_blocked"] if blocked else []
    if any(b - a > MAX_HOLE_US for c in cameras for a, b in c.holes or ()):
        shared.append("hole_too_long")
    rig = shared + (["one_camera"] if len(cameras) < 2 else [])
    solvers = {"dashsplat": _dashsplat(touched, proofs, start, end) + shared, "visual_rig": rig}
    return tuple(Eligibility(name, not c, _reasons(c)) for name, c in solvers.items())


def window_clips(
    manifest: CaptureManifest, alignments: Alignments, start_us: int, end_us: int
) -> list[str]:
    """The clips whose evidence ``align_window`` needs for this window."""
    if alignments.manifest_digest != manifest.digest:
        raise EvidenceError(_STALE)
    groups = _timeline(manifest, {}, alignments)
    _check_window(start_us, end_us, max((g.end for g in groups), default=0))
    return [c.clip_id for g in _touched(groups, start_us, end_us)[1] for c in g.clips.values()]


def align_window(
    manifest: CaptureManifest,
    start_us: int,
    end_us: int,
    *,
    evidence: Evidence | None = None,
    alignments: Alignments | None = None,
) -> SyncReport:
    """Describe ``[start_us, end_us)``. Without evidence the answer is a blocked window.

    ``alignments`` from ``align_groups`` save lining the cameras up again. The evidence then
    only has to hold the clips that ``window_clips`` names.
    """
    proofs = _proofs(manifest, evidence)
    if alignments is not None and (
        alignments.manifest_digest != manifest.digest
        or any(alignments.clips.get(k) != p.fingerprint for k, p in proofs.items())
    ):
        raise EvidenceError(_STALE)
    groups = _timeline(manifest, proofs, alignments)
    duration = max((g.end for g in groups), default=0)
    _check_window(start_us, end_us, duration)
    touched, wide = _touched(groups, start_us, end_us)
    if alignments is None:
        found = {g.index: _align_group(g) for g in wide}
    else:
        for group in wide:
            held = [c.clip_id for c in group.clips.values() if c.clip_id in alignments.clips]
            if not proofs.keys() >= set(held):
                raise EvidenceError(_STALE)
            _load(group, proofs)
        found = {g.index: alignments.groups[g.index].cameras for g in wide}

    roles = [r for r in ROLES if any(r in g.clips for g in touched)]
    every = {r: _every_frame(r, wide, found) for r in dict.fromkeys(["front", *roles])}
    inside = {r: [row for row in rows if start_us <= row[0] < end_us] for r, rows in every.items()}
    front_times = [row[0] for row in inside["front"]]
    cameras = []
    for role in roles:
        tracks = [g.tracks[role] for g in touched if role in g.tracks]
        known = all(
            (a := found[g.index].get(role)) is not None and a.offset is not None
            for g in touched
            if role in g.clips
        )
        cameras.append(
            _camera_frames(role, inside[role], start_us, end_us, tracks[0].interval, known)
        )
    half = next((g.front.interval // 2 for g in touched if g.front), 0)
    pairing = tuple(
        (r, _pair(front_times, every[r], start_us, end_us, half)) for r in roles if r != "front"
    )
    codes = _window_reasons(groups, touched, found, front_times, evidence, start_us, end_us)

    shown = {row[1].clip_id for rows in inside.values() for row in rows}
    clocks = tuple(
        _group_clock(g, found[g.index], proofs)
        for g in wide
        if g in touched or shown & {c.clip_id for c in g.clips.values()}
    )
    return SyncReport(
        SCHEMA_VERSION,
        manifest.digest,
        start_us,
        end_us,
        duration,
        "blocked" if codes else "ready",
        _reasons(codes),
        clocks,
        tuple(cameras),
        pairing,
        _eligibility(touched, proofs, cameras, bool(codes), start_us, end_us),
    )


# --- collecting evidence ----------------------------------------------------------------------


def _decode_shake(ffmpeg: str, path: Path, index: int, cancel: Cancel) -> bytes:
    """A tiny grey copy of every shown frame, straight from the decoder."""
    argv = [
        ffmpeg,
        *("-v", "error", "-nostdin", "-noautorotate"),
        *inventory._input_argv(path),
        *("-map", f"0:{index}"),
        *("-vf", f"scale={_MOTION_WIDTH}:{_MOTION_HEIGHT}:flags=area,format=gray"),
        *("-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"),
    ]
    return inventory._run(argv, cancel, DECODE_TIMEOUT_S)


def _shake(raw: bytes, times: np.ndarray, keyframes: tuple[int, ...]) -> np.ndarray:
    """Vertical movement into each frame, without slow flow or brightness steps."""
    if len(times) < 2:
        return np.full(len(times), np.nan)
    frames = np.frombuffer(raw, np.uint8).reshape(len(times), _MOTION_HEIGHT, _MOTION_WIDTH)
    frames = frames.astype(np.float32)
    frames -= frames.mean(axis=(1, 2), keepdims=True)
    change = frames[1:] - frames[:-1]
    slope = np.gradient((frames[1:] + frames[:-1]) / 2, axis=1)
    moved = -(change * slope).sum(axis=(1, 2)) / ((slope * slope).sum(axis=(1, 2)) + 1e-3)
    steps = np.diff(times)
    usual = np.median(steps)
    rate = np.where(steps <= HOLE_FACTOR * usual, moved * usual / np.maximum(steps, 1), np.nan)
    for key in keyframes:  # the picture is rebuilt there
        if 0 < key <= len(rate):
            rate[key - 1] = np.nan
    have = np.isfinite(rate)
    window = np.ones(9)
    total = np.convolve(np.where(have, rate, 0), window)[4 : 4 + len(rate)]
    count = np.convolve(have.astype(float), window)[4 : 4 + len(rate)]
    return np.concatenate([[np.nan], rate - total / np.maximum(count, 1)])[: len(times)]


def _motion(path: Path, clip: Clip, cancel: Cancel) -> tuple[bytes | None, str | None]:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        return None, "ffmpeg_missing"
    with verified(path, clip, cancel):
        try:
            raw = _decode_shake(ffmpeg, path, clip.video.index, cancel)
        except inventory._Rejected as rejected:
            return None, str(rejected.state)
    times = _local_times(clip)
    if len(raw) != len(times) * _MOTION_WIDTH * _MOTION_HEIGHT:
        return None, "frame_count_differs"
    return _shake(raw, times, clip.video.keyframes).astype("<f8").tobytes(), None


def _needs_motion(proofs: dict[str, ClipEvidence], clips: list[Clip]) -> set[str]:
    """Clips whose offset the telemetry values do not already settle, with their front clip."""
    tracks = {c.role: (c, _track(c, proofs[c.clip_id])) for c in clips}
    wanted: set[str] = set()
    if "front" not in tracks:
        return wanted
    front_clip, front = tracks.pop("front")
    for clip, track in tracks.values():
        values = _by_telemetry(front, track)[0]
        others = (_by_sequence(front, track)[0], _by_clip_end(front, track)[0])
        if values is None or not any(
            o is not None and abs(o - values) <= AGREE_FRAMES * front.interval for o in others
        ):
            wanted |= {front_clip.clip_id, clip.clip_id}
    return wanted


def collect_evidence(
    manifest: CaptureManifest, files: Mapping[str, Path], *, cancel: Cancel = lambda: False
) -> Evidence:
    """Read telemetry, and picture motion where needed. ``files`` comes from ``resolve_files``."""
    drive = _drive(manifest)
    clips = [c for group, _ in drive for c in _usable(group)]
    if any(c.clip_id not in files for c in clips):
        raise EvidenceError("a clip's file is no longer there; inspect the capture again")
    proofs = {}
    for clip in clips:
        inventory._check(cancel)
        telemetry = read_telemetry(files[clip.clip_id], clip, cancel=cancel)
        proofs[clip.clip_id] = ClipEvidence(clip.clip_id, clip.sha256, telemetry)
    for group, _ in drive:
        inventory._check(cancel)
        wanted = _needs_motion(proofs, _usable(group))
        for clip in _usable(group):
            if clip.clip_id in wanted:
                motion, problem = _motion(files[clip.clip_id], clip, cancel)
                proofs[clip.clip_id] = ClipEvidence(
                    clip.clip_id, clip.sha256, proofs[clip.clip_id].telemetry, motion, problem
                )
    return Evidence(manifest.digest, tuple(proofs[c.clip_id] for c in clips))
