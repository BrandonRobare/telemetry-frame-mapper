"""The route of a drive's saved window, read from the front camera's telemetry on request.

Nothing is stored. A position leaves here only as metres east and north of the first one in the
window, and none is part of a message.
"""

from __future__ import annotations

import math
from statistics import median

from backend.db.models import TeslaDrive
from backend.services.tesla import inventory, measure, store
from backend.services.tesla.telemetry import EvidenceError, Sample, SampleStatus, read_telemetry

GAP_US = 1_000_000  # observations further apart than this are not joined
SAMPLE_US = 200_000  # about five samples a second are answered
CHANGE_US = 100_000  # soonest a change of gear, movement or position adds another sample
STOPPED_MPS = 0.1
# A step longer than a car can make, with room for the scatter of a satellite fix.
MAX_SPEED_MPS = 100.0
JUMP_SLACK_M = 20.0
EARTH_RADIUS_M = 6_371_000
_GEARS = {0: "park", 1: "drive", 2: "reverse", 3: "neutral"}

NO_WINDOW = "No window is saved for this drive. Choose one under Clips."
UNREADABLE = "The telemetry of these clips could not be read."
_CHANGED = "a clip changed since it was inspected; inspect the capture again"


def _empty(state: str, message: str, start_us=None, end_us=None) -> dict:
    return {
        "state": state,
        "message": message,
        "start_us": start_us,
        "end_us": end_us,
        "has_position": False,
        "cameras": [],
        "segments": [],
        "gaps": [],
    }


def _telemetry(selection: store.Selection, drive, clip_ids: set[str]) -> list:
    """The telemetry of the named front clips, checked as a measurement checks them."""
    store.confirm(selection)
    clips = [c for group in drive.groups for c in group.clips if c.clip_id in clip_ids]
    try:
        files = inventory.resolve_files(selection.root or list(selection.files))
        if not clip_ids <= files.keys():
            raise EvidenceError(_CHANGED)
        return [read_telemetry(files[clip.clip_id], clip) for clip in clips]
    except OSError:
        store.confirm(selection)  # a drive pulled part way through is the better explanation
        raise EvidenceError(_CHANGED) from None
    except inventory.CaptureError:
        store.confirm(selection)
        raise


def _position(sample: Sample) -> tuple[float, float] | None:
    """(latitude, longitude). Both absent and both zero mean there is no fix."""
    found = sample.latitude_deg, sample.longitude_deg
    return None if None in found or found == (0, 0) else found


def _metres(origin: tuple[float, float], here: tuple[float, float]) -> tuple[float, float]:
    """(east, north) on a plane at the origin, the short way round the 180th meridian."""
    turn = (here[1] - origin[1] + 180) % 360 - 180
    east = math.radians(turn) * math.cos(math.radians(origin[0])) * EARTH_RADIUS_M
    return east, math.radians(here[0] - origin[0]) * EARTH_RADIUS_M


def _out(time_us: int, sample: Sample, at: tuple[float, float] | None) -> dict:
    heading, gear = sample.heading_deg, sample.gear
    # Zero is not sent, and park is 0. Only a recorded standstill tells it from a missing gear.
    if gear is None and sample.speed_mps is not None and abs(sample.speed_mps) < STOPPED_MPS:
        gear = 0
    return {
        "t_us": time_us,
        "speed_mps": None if sample.speed_mps is None else round(sample.speed_mps, 2),
        "heading_deg": None if heading is None else round(heading % 360, 1) % 360,
        "gear": _GEARS.get(gear),
        "east_m": None if at is None else round(at[0], 2),
        "north_m": None if at is None else round(at[1], 2),
    }


def _runs(observed: list[tuple[int, Sample]]) -> list[list[dict]]:
    """Unbroken stretches: no long silence and no impossible jump inside one."""
    runs, origin, fix, before = [], None, None, 0
    for time_us, sample in observed:
        here, at, jumped = _position(sample), None, False
        if here is not None:
            origin = origin or here
            at = _metres(origin, here)
            if fix is not None:
                reach = MAX_SPEED_MPS * (time_us - fix[0]) / 1e6 + JUMP_SLACK_M
                jumped = math.dist(at, fix[1]) > reach
            fix = time_us, at
        if not runs or jumped or time_us - before > GAP_US:
            runs.append([])
        runs[-1].append(_out(time_us, sample, at))
        before = time_us
    return runs


def _kind(sample: dict) -> tuple:
    speed = sample["speed_mps"]
    stopped = speed is None or abs(speed) < STOPPED_MPS
    return sample["gear"], stopped, sample["east_m"] is None


def _thin(run: list[dict]) -> list[dict]:
    """About five a second; the ends stay, and a change shows within a tenth of a second."""
    kept = [run[0]]
    for sample in run[1:]:
        since = sample["t_us"] - kept[-1]["t_us"]
        if since >= SAMPLE_US or (since >= CHANGE_US and _kind(sample) != _kind(kept[-1])):
            kept.append(sample)
    if kept[-1] is not run[-1]:
        kept.append(run[-1])
    return kept


def _answer(start_us: int, end_us: int, times: list[int], observed: list) -> dict:
    steps = [b - a for a, b in zip(times, times[1:], strict=False)]
    step = int(median(steps)) if steps else 0
    segments = [
        {
            # A frame lasts until the next one, so the first and last are held that long.
            "start_us": max(start_us, run[0]["t_us"] - step),
            "end_us": min(end_us, run[-1]["t_us"] + step),
            "samples": _thin(run),
        }
        for run in _runs(observed)
    ]
    seen = [(s["start_us"], s["samples"][0]["t_us"]) for s in segments]
    last = [(start_us, start_us)] + [(s["samples"][-1]["t_us"], s["end_us"]) for s in segments]
    # (time of the observation, edge of its segment) on both sides of each silence
    gaps = [
        [edge, begin]
        for (time_us, edge), (begin, first) in zip(last, [*seen, (end_us, end_us)], strict=True)
        if first - time_us > GAP_US
    ]
    return {
        "state": "ok",
        "message": None,
        "start_us": start_us,
        "end_us": end_us,
        "has_position": any(s["east_m"] is not None for x in segments for s in x["samples"]),
        "segments": segments,
        "gaps": gaps,
    }


def read(selection: store.Selection, drive, row: TeslaDrive | None) -> dict:
    """The route of the saved window. ``drive`` is the manifest of the row's drive.

    Raises ``store.MediaError`` for recordings that may not be read and
    ``inventory.CaptureError`` for a clip that is no longer the inspected one.
    """
    if row is None or row.window_report is None:
        return _empty("no_window", NO_WINDOW)
    try:
        start_us, end_us, frames = measure.read_window_frames(row)
    except measure.Unreadable as exc:
        return _empty("measure_again", str(exc))
    try:
        found = _telemetry(selection, drive, {clip_id for clip_id, _, _ in frames})
    except store.MediaError as exc:
        if str(exc) != store.NOT_CONNECTED:
            raise
        return _empty("not_connected", str(exc), start_us, end_us)
    if found and all(t.problem for t in found):
        return _empty("unreadable", UNREADABLE, start_us, end_us)
    samples = {t.clip_id: t.samples for t in found}
    observed = sorted(
        (
            (time_us, sample)
            for clip_id, native, time_us in frames
            if native < len(samples.get(clip_id, ()))
            and (sample := samples[clip_id][native]).status is SampleStatus.USABLE
        ),
        key=lambda pair: pair[0],
    )
    window = measure.read_window(row)
    answer = _answer(start_us, end_us, [t for _, _, t in frames], observed)
    return answer | {"cameras": [camera["role"] for camera in window["holes"]] if window else []}
