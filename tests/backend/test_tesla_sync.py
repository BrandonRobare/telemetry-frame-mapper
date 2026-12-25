"""Camera alignment against a synthetic world whose truth is known.

The world has one shared clock of uneven frame "ticks". Each camera records a range of ticks, so
two frames with the same tick show the same moment. Telemetry and camera shake are smooth
functions of real time. No real footage, places or processes, except the last test.
"""

import hashlib
import json
import random
import shutil
import subprocess
from array import array
from dataclasses import dataclass, replace
from datetime import datetime, timedelta

import numpy as np
import pytest

from backend.services.tesla import inventory, sync
from backend.services.tesla.inventory import (
    ROLES,
    CaptureManifest,
    Clip,
    ClipGroup,
    ClipState,
    VideoStream,
    inspect_capture,
    resolve_files,
)
from backend.services.tesla.sync import (
    ClipEvidence,
    Evidence,
    align_window,
    collect_evidence,
)
from backend.services.tesla.telemetry import ClipTelemetry, EvidenceError, Sample, SampleStatus
from tests.backend.test_tesla_telemetry import (
    LATITUDE,
    LONGITUDE,
    clip_file,
    message,
    packet,
    probe,  # noqa: F401
)

pytestmark = pytest.mark.integration

FOUR = ("front", "back", "left_repeater", "right_repeater")
SIZES = {"front": (2896, 1876)}
BASE = datetime(2026, 1, 2, 3, 0, 0)
TICKS = 12_000


class World:
    def __init__(self, seed=0):
        rng = np.random.default_rng(seed)
        steps = rng.uniform(0.020, 0.036, TICKS)
        self.time = np.concatenate([[0.0], np.cumsum(steps)])
        knots = np.arange(0, self.time[-1] + 10, 0.1)
        self.knots = knots
        self.channels = {
            name: (scale, offset, rng.standard_normal(len(knots)))
            for name, scale, offset in (
                ("speed_mps", 3.0, 15.0),
                ("accelerator", 5.0, 40.0),
                ("steering_deg", 8.0, 0.0),
                ("ax_mps2", 1.0, 0.0),
                ("ay_mps2", 1.0, 0.0),
                ("heading_deg", 20.0, 90.0),
            )
        }
        self.fast = np.arange(0, self.time[-1] + 10, 0.03)
        self.shake_values = rng.standard_normal(len(self.fast))

    def values(self, moment: float) -> dict:
        return {
            name: offset + scale * float(np.interp(moment, self.knots, noise))
            for name, (scale, offset, noise) in self.channels.items()
        }

    def shake(self, moments):
        return np.interp(moments, self.fast, self.shake_values)


@dataclass
class Cam:
    start: int
    end: int
    counter: int | None = 0  # None: no sequence at all
    drop: tuple = ()  # ticks the camera never recorded
    telemetry: bool = True
    motion: bool = True
    codec: str = "h264"
    parked: int | None = None  # no telemetry from this tick on
    stationary: bool = False
    position: bool = True
    sequence: object = None  # tick -> sequence, for broken counters
    drift: float = 0.0  # camera clock runs fast by this fraction
    skew: float = 0.0  # seconds added to this camera's presentation times' meaning (wrong motion)
    jitter: tuple = ()  # (from, to) seconds of the file whose times are written 8 ms late
    noise: float = 0.0  # telemetry values of this camera differ from the front's by this much
    late_end: float = 0.0  # seconds the last frame is written late
    step: tuple = ()  # (tick, seconds): every time from that tick on is written that much early

    def ticks(self):
        return [n for n in range(self.start, self.end) if n not in self.drop]


def evidence_for(world: World, clip_id: str, cam: Cam) -> ClipEvidence:
    ticks = cam.ticks()
    digest = clip_id * 2
    samples = []
    for tick in ticks:
        if not cam.telemetry or (cam.parked is not None and tick >= cam.parked):
            status = SampleStatus.UNSUPPORTED_CODEC if cam.codec == "hevc" else SampleStatus.MISSING
            samples.append(Sample(status))
            continue
        moment = float(world.time[tick])
        values = world.values(5.0 if cam.stationary else moment)
        if cam.stationary:
            values["speed_mps"] = None
        if cam.noise:
            rng = np.random.default_rng([int(clip_id[:8], 16), tick])
            values = {
                k: None if v is None else v + cam.noise * world.channels[k][0] * rng.normal()
                for k, v in values.items()
            }
        sequence = None
        if cam.sequence is not None:
            sequence = cam.sequence(tick)
        elif cam.counter is not None:
            sequence = tick + cam.counter
        if cam.position:
            values |= {"latitude_deg": LATITUDE, "longitude_deg": LONGITUDE}
        samples.append(Sample(SampleStatus.USABLE, sequence=sequence, **values))
    motion = None
    if cam.motion:
        moments = world.time[ticks] + cam.skew
        middle = np.concatenate([[moments[0]], (moments[1:] + moments[:-1]) / 2])
        noise = np.random.default_rng(int(clip_id[:8], 16)).standard_normal(len(ticks))
        sign = -1.0 if cam.codec == "h264" else 1.0
        shake = sign * world.shake(middle) + 0.2 * noise
        if cam.stationary:
            shake = 0.05 * noise
        shake[0] = np.nan
        motion = shake.astype("<f8").tobytes()
    telemetry = ClipTelemetry(clip_id, digest, tuple(samples))
    return ClipEvidence(clip_id, digest, telemetry, motion)


def capture(world: World, *groups: dict, stamps=None, sizes=SIZES, folder="RecentClips"):
    """A manifest and its evidence. Each group is {role: Cam}."""
    built, proofs = [], []
    for number, cameras in enumerate(groups):
        front = cameras.get("front") or next(iter(cameras.values()))
        when = BASE + timedelta(seconds=round(float(world.time[front.start])))
        if stamps:
            when = BASE + timedelta(seconds=stamps[number])
        stamp = when.strftime("%Y-%m-%d_%H-%M-%S")
        clips = []
        for role in ROLES:
            if role not in cameras:
                continue
            cam = cameras[role]
            clip_id = hashlib.sha256(f"{number}-{role}".encode()).hexdigest()[:32]
            ticks = cam.ticks()
            moments = world.time[ticks] - world.time[ticks[0]]
            written = moments * (1 + cam.drift)
            for begin, finish in cam.jitter:
                written = written + 0.008 * ((moments >= begin) & (moments < finish))
            if cam.step:
                written = written - cam.step[1] * (np.array(ticks) >= cam.step[0])
            written[-1] += cam.late_end
            pts = array("q", [round(float(m) * 10000) for m in written - written[0]])
            width, height = sizes.get(role, (1448, 938))
            video = VideoStream(
                0,
                None,
                cam.codec,
                width,
                height,
                0,
                1,
                10000,
                None,
                pts.tobytes(),
                tuple(range(0, len(ticks), 18)),
            )
            name = f"{stamp}-{role}.mp4"
            clips.append(Clip(clip_id, name, role, ClipState.USABLE, 1, clip_id * 2, video))
            proofs.append(evidence_for(world, clip_id, cam))
        missing = tuple(r for r in FOUR if r not in cameras)
        built.append(
            ClipGroup(folder, "", stamp, when.isoformat(), tuple(clips), missing),
        )
    manifest = CaptureManifest(2, tuple(built), (), False)
    return manifest, Evidence(manifest.digest, tuple(proofs))


def four(start=0, length=600, **changes):
    cameras = {role: Cam(start, start + length) for role in FOUR}
    for role, change in changes.items():
        cameras[role] = replace(cameras[role], **change)
    return cameras


def align(manifest, evidence, start=None, end=None):
    probe_report = align_window(manifest, 0, 1, evidence=evidence)
    start = 0 if start is None else start
    end = probe_report.duration_us if end is None else end
    return align_window(manifest, start, end, evidence=evidence)


def codes(report):
    return {reason.code for reason in report.reasons}


def clock(report, role, group=0):
    (found,) = [c for c in report.groups[group].cameras if c.role == role]
    return found


def estimate(report, role, method, group=0):
    (found,) = [e for e in clock(report, role, group).estimates if e.method == method]
    return found


def verdict(report, solver):
    (found,) = [e for e in report.eligibility if e.solver == solver]
    return found.eligible, {reason.code for reason in found.reasons}


def tick_of(manifest, cameras_by_group, clip_id, native):
    for number, group in enumerate(manifest.groups):
        for clip in group.clips:
            if clip.clip_id == clip_id:
                return cameras_by_group[number][clip.role].ticks()[native]
    raise AssertionError(clip_id)


def assert_pairs_are_true(report, manifest, groups, tolerance=1, skip=()):
    """Every pair must show the same tick, give or take ``tolerance``. Returns the pair count."""
    front = report.frames("front")
    total = 0
    for role in {c.role for c in report.cameras} - {"front", *skip}:
        frames = report.frames(role)
        for (front_clip, front_native, _), index in zip(front, report.pairs(role), strict=True):
            if index is None:
                continue
            clip_id, native, _ = frames[index]
            truth = tick_of(manifest, groups, front_clip, front_native)
            found = tick_of(manifest, groups, clip_id, native)
            assert abs(found - truth) <= tolerance, (role, truth, found)
            total += 1
    return total


@pytest.fixture(scope="module")
def world():
    return World()


def staggered(world, **changes):
    cameras = {
        "front": Cam(0, 600),
        "left_repeater": Cam(12, 600),
        "back": Cam(31, 600),
    }
    for role, change in changes.items():
        cameras[role] = replace(cameras[role], **change)
    return cameras


def native_for_sequence(report, role, tick):
    """Native frame ID of the camera frame paired with the front frame at ``tick``."""
    index = report.pairs(role)[tick]
    return report.frames(role)[index][1]


def test_staggered_starts_map_one_sequence_to_31_19_and_0(world):
    cameras = staggered(world)
    report = align(*capture(world, cameras))
    assert report.status == "ready", report.reasons
    assert report.frames("front")[31][1] == 31
    assert native_for_sequence(report, "left_repeater", 31) == 19
    assert native_for_sequence(report, "back", 31) == 0
    assert report.pairs("back")[30] is None
    assert clock(report, "back").counter_difference == 0
    assert clock(report, "back").sequence_used
    expected = round(float(world.time[31]) * 1_000_000)
    assert abs(clock(report, "back").offset_us - expected) < 5_000


def test_a_camera_whose_counter_runs_17_ahead_is_paired_by_the_other_evidence(world):
    first = staggered(world, back=dict(counter=17))
    second = {role: replace(cam, start=cam.start + 610, end=1210) for role, cam in first.items()}
    second["back"] = replace(second["back"], counter=5)
    manifest, evidence = capture(world, first, second)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert native_for_sequence(report, "back", 31) == 0
    for group, difference in ((0, 17), (1, 5)):
        found = clock(report, "back", group)
        assert (found.counter_difference, found.sequence_used) == (difference, False)
        assert not estimate(report, "back", "sequence", group).used
        assert found.method == "telemetry"
    assert assert_pairs_are_true(report, manifest, [first, second], tolerance=0) > 2000


# Counters seen on real cars: another car's back camera runs 13 or 17 ahead, and an older one
# has a counter of its own that says nothing about the front's but can land near it.
@pytest.mark.parametrize(
    "counter",
    [
        lambda tick: tick + 13,
        lambda tick: tick + 17,
        lambda tick: tick + 2,
        lambda tick: tick + 900,
        lambda tick: 3 + tick * 11 // 10,
    ],
    ids=["13 ahead", "17 ahead", "near by chance", "far away", "another rate"],
)
def test_a_back_counter_that_is_not_the_fronts(world, counter):
    cameras = staggered(world, back=dict(sequence=counter))
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "ready", (report.reasons, clock(report, "back").estimates)
    assert not clock(report, "back").sequence_used
    assert_pairs_are_true(report, manifest, [cameras], tolerance=0)


@pytest.mark.parametrize("cut", [40, 90, 200])
def test_a_file_cut_short_loses_the_clip_end_vote(world, cut):
    cameras = staggered(world, back=dict(end=600 - cut, counter=13))
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    ends = estimate(report, "back", "clip_end")
    assert not ends.used and ends.residual_us > 500_000
    assert estimate(report, "back", "telemetry").used and estimate(report, "back", "motion").used
    assert clock(report, "back").counter_difference == 13
    assert_pairs_are_true(report, manifest, [cameras], tolerance=0)


def test_the_counter_and_the_clip_ends_alone_are_not_enough(world):
    cameras = staggered(world)
    cameras = {role: replace(cam, motion=False, stationary=True) for role, cam in cameras.items()}
    report = align(*capture(world, cameras))
    assert report.status == "blocked" and "not_enough_evidence" in codes(report)
    assert estimate(report, "back", "sequence").offset_us is not None
    assert estimate(report, "back", "clip_end").offset_us is not None
    assert estimate(report, "back", "telemetry").offset_us is None
    assert clock(report, "back").offset_us is None
    assert report.frames("back") == [] and set(report.pairs("back")) == {None}
    assert verdict(report, "visual_rig")[0] is False


def test_a_stationary_car_can_still_be_aligned_by_picture_motion_alone_with_ends(world):
    cameras = staggered(world)
    cameras = {role: replace(cam, telemetry=False) for role, cam in cameras.items()}
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert clock(report, "back").method == "motion"
    assert assert_pairs_are_true(report, manifest, [cameras]) > 1000


@pytest.mark.parametrize(
    "broken",
    [
        lambda tick: tick if tick < 300 else tick - 300,
        lambda tick: tick // 2,
        lambda tick: 1000,
    ],
    ids=["reset", "repeats", "frozen"],
)
def test_a_broken_counter_is_not_used(world, broken):
    cameras = staggered(world, back=dict(sequence=broken))
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert estimate(report, "back", "sequence").offset_us is None
    assert clock(report, "back").counter_difference is None
    assert report.status == "ready", report.reasons
    assert assert_pairs_are_true(report, manifest, [cameras], tolerance=0) > 1000


def test_a_counter_near_the_largest_value(world):
    top = 2**64 - 700
    cameras = staggered(world)
    cameras = {role: replace(cam, counter=top) for role, cam in cameras.items()}
    report = align(*capture(world, cameras))
    assert report.status == "ready", report.reasons
    assert native_for_sequence(report, "back", 31) == 0
    assert report.groups[0].sequence.anchor_sequence == top


def test_two_independent_sources_that_contradict_block_the_window(world):
    cameras = staggered(world, back=dict(counter=None, skew=0.4))
    manifest, evidence = capture(world, cameras)
    # Telemetry is exact here, so nothing asks for motion; make telemetry unconfirmed.
    cameras["back"] = replace(cameras["back"], end=560)
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "blocked" and "clocks_disagree" in codes(report)
    assert estimate(report, "back", "telemetry").offset_us is not None
    assert estimate(report, "back", "motion").offset_us is not None
    assert clock(report, "back").offset_us is None


def test_contradiction_with_no_way_to_settle_it_blocks(world):
    cameras = staggered(world, back=dict(end=560, counter=None, motion=False))
    report = align(*capture(world, cameras))
    assert report.status == "blocked" and "clocks_disagree" in codes(report)


def test_a_drifting_camera_clock_is_reported_and_blocks(world):
    cameras = staggered(world, back=dict(drift=0.02))
    report = align(*capture(world, cameras))
    assert report.status == "blocked" and "clock_drift" in codes(report)
    assert abs(clock(report, "back").drift_us) > 100_000


@pytest.mark.parametrize("drift", [0.003, 0.01])
def test_slow_drift_seen_on_only_part_of_a_file_still_blocks(world, drift):
    """Telemetry stops where the car parks; the drift does not."""
    cameras = staggered(world, back=dict(drift=drift, parked=250))
    report = align(*capture(world, cameras))
    assert report.status == "blocked" and "clock_drift" in codes(report)


def test_drift_is_scaled_up_when_the_front_has_telemetry_for_only_part(world):
    cameras = staggered(world, front=dict(parked=300), back=dict(drift=0.003))
    report = align(*capture(world, cameras))
    assert report.status == "blocked" and "clock_drift" in codes(report)


def test_dropped_frames_in_one_camera(world):
    dropped = tuple(range(200, 206))
    cameras = staggered(world, back=dict(drop=dropped))
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert clock(report, "back").dropped_frames == 6
    paired = report.pairs("back")
    assert all(paired[tick] is None for tick in dropped[1:-1])
    assert_pairs_are_true(report, manifest, [cameras], tolerance=0)
    (camera,) = [c for c in report.cameras if c.role == "back"]
    inside = [h for h in camera.holes if world.time[198] * 1e6 < h[0] < world.time[208] * 1e6]
    assert len(inside) == 1 and inside[0][1] - inside[0][0] > 100_000


def test_a_parked_half_without_telemetry(world):
    cameras = staggered(world)
    cameras = {role: replace(cam, parked=350) for role, cam in cameras.items()}
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert dict(clock(report, "back").telemetry) == {"missing": 250, "usable": 319}
    assert_pairs_are_true(report, manifest, [cameras], tolerance=0)


def six(length=600):
    return {role: Cam(0, length) for role in ROLES}


def test_eligibility(world):
    report = align(*capture(world, six()))
    assert verdict(report, "dashsplat") == (True, set())
    assert verdict(report, "visual_rig") == (True, set())
    assert all(r.message.endswith(".") for e in report.eligibility for r in e.reasons)
    for changes, code in (
        ({"front": dict(position=False)}, "telemetry_missing"),
        ({"front": dict(telemetry=False)}, "telemetry_missing"),
        ({"front": dict(stationary=True)}, "not_moving"),
        ({"front": dict(sequence=lambda tick: tick % 100)}, "front_clock"),
        ({"back": dict(codec="hevc", telemetry=False)}, "codec"),
    ):
        cameras = six()
        for role, change in changes.items():
            cameras[role] = replace(cameras[role], **change)
        eligible, reasons = verdict(align(*capture(world, cameras)), "dashsplat")
        assert not eligible and code in reasons, (code, reasons)
    report = align(*capture(world, four()))
    assert "roles_missing" in verdict(report, "dashsplat")[1]
    assert verdict(report, "visual_rig")[0]
    report = align(*capture(world, six(), sizes={}))
    assert verdict(report, "dashsplat")[1] == {"size_unknown"}


def test_a_six_camera_part_of_a_partial_drive_qualifies_on_its_own(world):
    manifest, evidence = capture(world, six(), four(start=612))
    whole = align(manifest, evidence)
    assert "roles_missing" in verdict(whole, "dashsplat")[1]
    part = align(manifest, evidence, 0, whole.groups[1].start_us - 500_000)
    assert verdict(part, "dashsplat") == (True, set())


def test_no_position_still_aligns(world):
    cameras = {role: replace(cam, position=False) for role, cam in staggered(world).items()}
    report = align(*capture(world, cameras))
    assert report.status == "ready" and not clock(report, "front").position_present
    assert verdict(report, "visual_rig")[0]


def test_hevc_uses_only_ends_and_motion(world):
    cameras = staggered(world)
    cameras = {role: replace(cam, codec="hevc", telemetry=False) for role, cam in cameras.items()}
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert dict(clock(report, "back").telemetry) == {"unsupported_codec": 569}
    assert_pairs_are_true(report, manifest, [cameras])


def minutes(count, length=600, gap=12):
    return [four(start=n * (length + gap), length=length) for n in range(count)]


def test_a_hole_across_a_minute_is_measured_by_the_front_counter(world):
    groups = minutes(2)
    manifest, evidence = capture(world, *groups)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert [g.placement for g in report.groups] == ["first", "counter"]
    true_start = float(world.time[612]) * 1e6
    assert abs(report.groups[1].start_us - true_start) < 40_000
    for camera in report.cameras:
        (hole,) = camera.holes
        assert 200_000 < hole[1] - hole[0] < 450_000
    assert verdict(report, "visual_rig")[0]
    assert_pairs_are_true(report, manifest, groups, tolerance=0)


def test_a_missing_stretch_longer_than_allowed_disqualifies(world):
    groups = minutes(2, gap=60)
    report = align(*capture(world, *groups))
    assert report.status == "ready"
    assert "hole_too_long" in verdict(report, "visual_rig")[1]


def test_a_window_in_minute_three_returns_its_original_frames(world):
    groups = minutes(3)
    manifest, evidence = capture(world, *groups)
    third = align(manifest, evidence).groups[2].start_us
    report = align_window(manifest, third + 2_000_000, third + 4_000_000, evidence=evidence)
    assert report.status == "ready" and [g.index for g in report.groups] == [2]
    origin = report.groups[0].sequence
    for camera in report.cameras:
        ((clip_id, first, end, guard),) = camera.segments
        assert first > 0 and guard <= first and guard % 18 == 0 and first - guard < 18
        clip = next(c for c in manifest.groups[2].clips if c.clip_id == clip_id)
        assert clip.role == camera.role
    # Each front frame traces back to its sequence number through the stored transform.
    anchor = report.groups[0].sequence
    num, den = anchor.rate
    for clip_id, native, time_us in report.frames("front")[::7]:
        expected = tick_of(manifest, groups, clip_id, native)
        traced = anchor.anchor_sequence + (time_us - anchor.anchor_us) * num / den / 1e6
        assert abs(traced - expected) <= 5  # one rate for uneven steps; native IDs are exact
    assert origin.anchor_sequence == 2 * 612
    timing = clock(report, "front")
    clip_id, native, time_us = report.frames("front")[0]
    video = manifest.groups[2].clips[0].video
    pts = video.timestamps()[native]
    assert timing.time_base == (1, 10000)
    assert time_us == timing.global_us_at_first_pts + (pts - timing.first_pts) * 100


def test_window_edges(world):
    manifest, evidence = capture(world, four())
    whole = align(manifest, evidence)
    times = [t for _, _, t in whole.frames("front")]
    exact = align_window(manifest, times[10], times[20], evidence=evidence)
    assert [n for _, n, _ in exact.frames("front")] == list(range(10, 20))
    after = align_window(manifest, times[10] + 1, times[20] + 1, evidence=evidence)
    assert [n for _, n, _ in after.frames("front")] == list(range(11, 21))
    for start, end in (
        (5, 5),
        (6, 5),
        (-1, 5),
        (0, whole.duration_us + 1),
        (whole.duration_us, whole.duration_us + 1),
        (0.0, 5),
        (True, 5),
    ):
        with pytest.raises(sync.WindowError):
            align_window(manifest, start, end, evidence=evidence)


@pytest.mark.parametrize("why", ["counter reset", "no telemetry"])
def test_an_uncertain_boundary_allows_one_group_but_not_a_crossing(world, why):
    groups = minutes(2)
    for cam in groups[1].values():
        if why == "counter reset":
            cam.counter = -612
        else:
            cam.telemetry = False
    manifest, evidence = capture(world, *groups, stamps=[0, 18])
    report = align(manifest, evidence)
    assert report.status == "blocked" and "uncertain_boundary" in codes(report)
    assert [g.placement for g in report.groups] == ["first", "filename"]
    start = report.groups[1].start_us
    assert start == 18_000_000
    for window in ((0, 10_000_000), (start, start + 2_000_000)):
        inside = align_window(manifest, *window, evidence=evidence)
        assert inside.status == "ready", (window, inside.reasons)
    crossing = align_window(manifest, start - 1, start + 2_000_000, evidence=evidence)
    assert "uncertain_boundary" in codes(crossing)
    assert verdict(crossing, "visual_rig")[0] is False


def test_several_drives_are_refused(world):
    groups = minutes(2)
    manifest, evidence = capture(world, *groups, stamps=[0, 500])
    with pytest.raises(sync.SeveralDrives, match="one"):
        align_window(manifest, 0, 1, evidence=evidence)
    first, second = manifest.groups
    mixed = replace(manifest, groups=(first, replace(second, folder="SentryClips")))
    with pytest.raises(sync.SeveralDrives):
        align_window(mixed, 0, 1)
    with pytest.raises(sync.SeveralDrives):
        collect_evidence(mixed, {})


def test_without_evidence_the_window_is_blocked(world):
    manifest, _ = capture(world, four())
    report = align_window(manifest, 0, 1_000_000)
    assert report.status == "blocked" and "no_evidence" in codes(report)
    assert report.frames("front") and report.frames("back") == []


def test_evidence_for_other_bytes_is_refused(world):
    manifest, evidence = capture(world, four())
    with pytest.raises(EvidenceError):
        align_window(manifest, 0, 1, evidence=replace(evidence, manifest_digest="0" * 64))
    first, *rest = evidence.clips
    with pytest.raises(EvidenceError):
        align_window(
            manifest, 0, 1, evidence=replace(evidence, clips=(replace(first, sha256="0"), *rest))
        )


def test_the_report_is_stable_compact_and_private(world):
    groups = [{role: Cam(n * 612, n * 612 + 600) for role in ROLES} for n in range(2)]
    manifest, evidence = capture(world, *groups)
    first, second = align(manifest, evidence), align(manifest, evidence)
    assert first.to_json() == second.to_json() and first.digest == second.digest
    document = json.loads(first.to_json())
    assert document["digest"] == first.digest and document["manifest_digest"] == manifest.digest
    assert document["schema_version"] == sync.SCHEMA_VERSION
    body = {k: v for k, v in document.items() if k != "digest"}
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"))
    assert hashlib.sha256(canonical.encode()).hexdigest() == first.digest
    text = first.to_json() + repr(first) + repr(evidence)
    for secret in ("12.3456789", "45.6789123", ".mp4", "RecentClips"):
        assert secret not in text, secret
    assert len(first.to_json()) < 120_000
    other = align_window(manifest, 0, 1_000_000, evidence=evidence)
    assert other.digest != first.digest


def test_a_shake_that_repeats_is_not_a_clear_peak():
    times = np.arange(600) * 27_778
    values = np.sin(times / 1e6 * 2 * np.pi * 4)
    track = sync._Track("x", times, [None] * 600, np.empty((600, 0)), values, 27_778)
    assert sync._by_motion(track, track)[0] is None


def test_odd_files_do_not_crash_or_run_away(world):
    manifest, evidence = capture(world, {"front": Cam(0, 600), "back": Cam(0, 1)})
    report = align(manifest, evidence)
    assert report.status == "blocked" and len(report.frames("front")) == 600
    assert len(sync._shake(bytes(32 * 24), np.array([0]), ())) == 1
    fine = sync._Track("x", np.arange(20_000), [None] * 20_000, np.empty((20_000, 0)), None, 1)
    assert len(sync._shifts(fine)) == 2 * sync.SEARCH_US // sync.MIN_SHIFT_US + 1
    front, back = manifest.groups[0].clips
    huge = replace(back.video, pts=array("q", [0, 2**62]).tobytes())
    group = replace(manifest.groups[0], clips=(front, replace(back, video=huge)))
    report = align_window(replace(manifest, groups=(group,)), 0, 1_000_000)
    assert [camera.role for camera in report.cameras] == ["front"]


def test_each_stream_is_timed_by_its_own_time_base(world):
    cameras = staggered(world)
    manifest, evidence = capture(world, cameras)
    (group,) = manifest.groups

    def finer(clip):
        ticks = array("q", [9 * p for p in clip.video.timestamps()])
        video = replace(clip.video, time_base_den=90_000, pts=ticks.tobytes())
        return replace(clip, video=video) if clip.role == "back" else clip

    group = replace(group, clips=tuple(map(finer, group.clips)))
    manifest = replace(manifest, groups=(group,))
    evidence = replace(evidence, manifest_digest=manifest.digest)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert clock(report, "back").time_base == (1, 90_000)
    assert native_for_sequence(report, "back", 31) == 0
    assert assert_pairs_are_true(report, manifest, [cameras], tolerance=0) > 1000


def test_decoder_guard_frames_are_outside_the_window(world):
    manifest, evidence = capture(world, four())
    whole = align(manifest, evidence)
    start, end = 4_000_000, 6_000_000
    report = align_window(manifest, start, end, evidence=evidence)
    for camera in report.cameras:
        ((_, first, stop, guard),) = camera.segments
        assert guard < first < stop
        times = {n: t for _, n, t in whole.frames(camera.role)}
        assert all(times[n] < start for n in range(guard, first))
        wanted = [n for n, t in times.items() if start <= t < end]
        assert [n for _, n, _ in report.frames(camera.role)] == wanted
        if camera.role != "front":
            paired = [i for i in report.pairs(camera.role) if i is not None]
            assert paired and 0 <= min(paired) and max(paired) < len(wanted)


def test_minute_three_frames_are_the_ones_recorded_at_those_moments(world):
    groups = minutes(3)
    manifest, evidence = capture(world, *groups)
    third = align(manifest, evidence).groups[2].start_us
    report = align_window(manifest, third + 2_000_000, third + 4_000_000, evidence=evidence)
    opened = float(world.time[groups[2]["front"].start])
    for camera in report.cameras:
        for clip_id, native, time_us in report.frames(camera.role):
            moment = float(world.time[tick_of(manifest, groups, clip_id, native)])
            assert abs((time_us - report.groups[0].start_us) - (moment - opened) * 1e6) < 6_000


def test_one_camera_is_no_rig(world):
    report = align(*capture(world, {"front": Cam(0, 600)}))
    assert report.status == "ready"
    assert verdict(report, "visual_rig") == (False, {"one_camera"})


def test_stored_evidence_keeps_the_counter_and_tells_zero_from_absent():
    samples = (
        Sample(SampleStatus.USABLE, sequence=2**64 - 1, speed_mps=0.0),
        Sample(SampleStatus.USABLE, sequence=0),
        Sample(SampleStatus.CONFLICTING),
    )
    kept = ClipEvidence("a" * 32, "b" * 64, ClipTelemetry("a" * 32, "b" * 64, samples))
    again = ClipEvidence.decode(kept.encode())
    assert again == kept and again.telemetry.samples == samples
    assert [s.speed_mps for s in again.telemetry.samples] == [0.0, None, None]


# --- what real recordings do: times that jitter, and clip ends a frame out -----------------------

LATE = ((8.0, 14.0), (31.0, 38.0), (50.0, 53.5))  # blocks 8 ms late that come back
OTHER = ((0.0, 4.0), (19.0, 27.0), (42.0, 47.0))


def jittering(world, **changes):
    """One-minute files with staggered starts."""
    cameras = {"front": Cam(0, 2160), "left_repeater": Cam(12, 2160), "back": Cam(31, 2160)}
    for role, change in changes.items():
        cameras[role] = replace(cameras[role], **change)
    for role, blocks in (("front", OTHER), ("back", LATE), ("left_repeater", LATE)):
        if "jitter" not in changes.get(role, {}):
            cameras[role] = replace(cameras[role], jitter=blocks)
    return cameras


def assert_ready_and_true(world, cameras):
    manifest, evidence = capture(world, cameras)
    report = align(manifest, evidence)
    assert report.status == "ready", (report.reasons, clock(report, "back"))
    assert estimate(report, "back", "telemetry").used
    assert assert_pairs_are_true(report, manifest, [cameras]) > 800
    return report


@pytest.mark.parametrize(
    ("back", "front"),
    [
        ({}, {}),
        # Telemetry for a quarter of the file, one camera jittering. Two cameras stepping opposite
        # ways inside so short a stretch look exactly like a drift and are blocked.
        ({"parked": 540, "counter": 17}, {"jitter": ()}),
        ({"parked": 1360}, {}),  # two thirds
        ({"noise": 0.3}, {}),  # values that match a little less well
    ],
    ids=["whole file", "a quarter", "two thirds", "noisier values"],
)
def test_jittering_times_are_not_drift(world, back, front):
    cameras = jittering(world, back=back, front=front)
    assert_ready_and_true(world, cameras)
    # The counters themselves must call it steady, without help from the telemetry values.
    manifest, evidence = capture(world, cameras)
    proofs = {proof.clip_id: proof for proof in evidence.clips}
    tracks = {c.role: sync._track(c, proofs[c.clip_id]) for c in manifest.groups[0].clips}
    assert sync._counter_drift(tracks["front"], tracks["back"])[1] is False


@pytest.mark.parametrize("counter", [17, -1])
def test_clip_ends_a_frame_and_a_little_out_still_support_the_telemetry(world, counter):
    frame = float(np.median(np.diff(world.time[:600])))
    cameras = staggered(world, back=dict(counter=counter, late_end=frame + 0.001, motion=False))
    report = assert_ready_and_true(world, cameras)
    ends = estimate(report, "back", "clip_end")
    assert ends.used and abs(ends.residual_us) > frame * 1e6
    truth = float(world.time[31]) * 1e6
    assert abs(clock(report, "back").offset_us - truth) < 6_000  # the precise one is the answer


def test_a_method_that_only_votes_is_never_the_answer():
    """However precise the others claim to be, one more than a frame away cannot win."""
    found = {
        "telemetry": (100_000, 40_000, ""),  # a wide match
        "sequence": (130_000, 0, ""),
        "clip_end": (130_000, 28_000, ""),
        "motion": (None, None, ""),
    }
    assert sync._choose(found, 28_000) == ("telemetry", None)
    found["clip_end"] = found["sequence"] = (143_000, 0, "")
    assert sync._choose(found, 28_000) == (None, "clocks_disagree")


@pytest.mark.parametrize(
    "back",
    [
        {"drift": 0.0005},
        {"drift": -0.0005},
        {"drift": 0.001, "parked": 1100},
        {"step": (1000, 0.029)},
        {"step": (1900, 0.029)},
        {"step": (1000, -0.035), "parked": 1500},
    ],
    ids=["slow", "slow the other way", "slow, half seen", "step", "late step", "step, part seen"],
)
def test_real_drift_and_lasting_steps_still_block_through_the_jitter(world, back):
    report = align(*capture(world, jittering(world, back=back)))
    assert report.status == "blocked" and "clock_drift" in codes(report), clock(report, "back")


# --- random offsets, drops and counter errors against the known truth ------------------------


def test_random_cases_never_pair_the_wrong_frames(world):
    """A report that says ready must be right. Blocking is always allowed.

    A few seeded cases, to stay well inside the test timeout. Run thousands by hand after
    changing how offsets are estimated or accepted.
    """
    ready = blocked = 0
    for seed in range(10):
        rng = random.Random(seed)
        base = rng.randrange(0, 9000)
        cameras = {}
        for role in FOUR:
            start = base + (0 if role == "front" else rng.randrange(-60, 60)) + 60
            cameras[role] = Cam(start, base + 660 - rng.choice((0, 0, 1, 2)))
        for _ in range(rng.randrange(0, 6)):  # faults, several may hit one camera
            cam = cameras[rng.choice(FOUR)]
            at = rng.randrange(cam.start + 20, cam.end - 60)
            fault = rng.randrange(9)
            if fault == 0:
                cam.counter = rng.choice((1, -1, 17, 36, None))
            elif fault == 1:
                cam.drop = tuple(range(at, at + rng.randrange(1, 12)))
            elif fault == 2:
                cam.telemetry = False
            elif fault == 3:
                cam.motion = False
            elif fault == 4:
                cam.stationary = True
            elif fault == 5:
                cam.parked = base + 300
            elif fault == 6:
                cam.drift = rng.choice((0.01, 0.003))
            elif fault == 7:
                cam.skew = 0.3
            else:
                cam.end -= 30
        manifest, evidence = capture(world, cameras)
        report = align(manifest, evidence)
        aligned = {c.role for c in report.groups[0].cameras if c.offset_us is not None}
        assert_pairs_are_true(report, manifest, [cameras], skip={*FOUR} - aligned)
        for role in aligned - {"front"}:
            truth = float(world.time[cameras[role].ticks()[0]] - world.time[cameras["front"].start])
            assert abs(clock(report, role).offset_us - truth * 1e6) < 45_000, (seed, role)
        ready += report.status == "ready"
        blocked += report.status == "blocked"
    assert ready >= 3 and blocked >= 1, (ready, blocked)


# --- collecting evidence from files -----------------------------------------------------------


def file_capture(tmp_path, probe, world, cameras, order=None):  # noqa: F811
    """The same world written as packets in files, answered by the stand-in ffprobe."""
    folder = tmp_path / "private-owner" / "TeslaCam" / "RecentClips"
    for role, cam in cameras.items():
        ticks = cam.ticks()
        packets = []
        for tick in ticks:
            values = world.values(float(world.time[tick]))
            packets.append(
                packet(
                    message(
                        sequence=tick + cam.counter,
                        speed=values["speed_mps"],
                        accelerator=values["accelerator"],
                        steering=values["steering_deg"],
                        ax=values["ax_mps2"],
                        latitude=LATITUDE,
                        longitude=LONGITUDE,
                    )
                )
            )
        moments = world.time[ticks] - world.time[ticks[0]]
        pts = [round(float(m) * 10000) for m in moments]
        if order:  # B-frames: file order differs from presentation order
            packets, pts = order(packets), order(pts)
        path = folder / f"2026-01-02_03-00-00-{role}.mp4"
        probe.replies[path.name] = clip_file(path, packets, pts)
    root = folder.parent
    return root, inspect_capture(root), resolve_files(root)


def swap_pairs(items):
    out = list(items)
    for at in range(1, len(out) - 1, 2):
        out[at], out[at + 1] = out[at + 1], out[at]
    return out


def snapshot(root):
    return [(p.name, p.stat().st_mtime_ns, p.read_bytes()) for p in sorted(root.rglob("*.mp4"))]


def test_evidence_from_files_with_b_frames(tmp_path, probe, world, monkeypatch):  # noqa: F811
    monkeypatch.setattr(sync, "_decode_shake", lambda *a, **k: pytest.fail("not needed"))
    cameras = {"front": Cam(0, 300), "back": Cam(31, 300, counter=17)}
    root, manifest, files = file_capture(tmp_path, probe, world, cameras, order=swap_pairs)
    before = snapshot(root)
    evidence = collect_evidence(manifest, files)
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert clock(report, "back").counter_difference == 17
    assert native_for_sequence(report, "back", 31) == 0
    assert_pairs_are_true(report, manifest, [cameras], tolerance=0)
    assert snapshot(root) == before
    assert report.to_json() == align(manifest, collect_evidence(manifest, files)).to_json()
    text = report.to_json() + repr(report) + repr(evidence)
    assert "private-owner" not in text and str(tmp_path) not in text and "12.345" not in text


def test_evidence_refuses_changed_files_and_cancels(tmp_path, probe, world):  # noqa: F811
    cameras = {"front": Cam(0, 100), "back": Cam(0, 100)}
    _, manifest, files = file_capture(tmp_path, probe, world, cameras)
    with pytest.raises(inventory.InspectionCancelled):
        collect_evidence(manifest, files, cancel=lambda: True)
    with pytest.raises(EvidenceError):
        collect_evidence(manifest, {})
    victim = files[manifest.groups[0].clips[1].clip_id]
    victim.write_bytes(victim.read_bytes() + b"\0")
    with pytest.raises(EvidenceError):
        collect_evidence(manifest, files)


def test_motion_is_decoded_only_when_needed_and_problems_are_stated(
    tmp_path,
    probe,  # noqa: F811
    world,
    monkeypatch,
):
    cameras = {"front": Cam(0, 100), "back": Cam(0, 100)}
    _, manifest, files = file_capture(tmp_path, probe, world, cameras)
    # A hundred frames of unchanging telemetry cannot fix an offset, so pictures are decoded.
    for name, reply in list(probe.replies.items()):
        if isinstance(reply, dict):
            probe.replies[name] = reply
    monkeypatch.setattr(sync, "MIN_OVERLAP", 1000)
    evidence = collect_evidence(manifest, files)
    # The stand-in answers the decode with JSON, which is not the right number of bytes.
    assert [c.motion for c in evidence.clips] == [None, None]
    assert {c.motion_problem for c in evidence.clips} == {"frame_count_differs"}
    decodes = [run.argv for run in probe.runs if "rawvideo" in run.argv]
    assert len(decodes) == 2
    argv = decodes[0]
    for option, value in (("-protocol_whitelist", "file"), ("-enable_drefs", "0")):
        assert argv[argv.index(option) + 1] == value


@pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="FFmpeg is not installed"
)
def test_with_real_ffmpeg(tmp_path):
    """Two clips of one shaking scene, the second starting 11 frames late."""
    folder = tmp_path / "TeslaCam" / "RecentClips"
    folder.mkdir(parents=True)
    rng = np.random.default_rng(5)
    rows = np.interp(np.arange(400) / 4, np.arange(100), rng.random(100) * 255)
    shake = rng.integers(-6, 7, 240)

    def write(role, first, count, scale):
        frames = bytearray()
        for n in range(first, first + count):
            column = rows[100 + shake[n] : 100 + shake[n] + 96].astype(np.uint8)
            picture = np.repeat(column[:, None], 128, axis=1)
            frames += picture[:, ::scale].repeat(scale, axis=1).tobytes()
        codec = [
            "-c:v",
            "libx264",
            "-bf",
            "0",
            "-g",
            "18",
            "-sc_threshold",
            "0",
            "-pix_fmt",
            "yuv420p",
        ]
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray"]
            + ["-s", "128x96", "-r", "30", "-i", "pipe:0", *codec]
            + [str(folder / f"2026-01-02_03-00-00-{role}.mp4")],
            input=bytes(frames),
            check=True,
            timeout=60,
        )

    encoders = subprocess.run(["ffmpeg", "-v", "quiet", "-encoders"], capture_output=True)
    if b"libx264" not in encoders.stdout:
        pytest.skip("this FFmpeg cannot write H.264")
    write("front", 0, 240, 1)
    write("back", 11, 229, 2)
    manifest = inspect_capture(folder.parent)
    evidence = collect_evidence(manifest, resolve_files(folder.parent))
    assert [c.motion_problem for c in evidence.clips] == [None, None]
    report = align(manifest, evidence)
    assert report.status == "ready", report.reasons
    assert clock(report, "back").method == "motion"
    assert dict(clock(report, "back").telemetry) == {"missing": 229}
    assert abs(clock(report, "back").offset_us - 11 * 1_000_000 / 30) < 17_000
    front = [n for _, n, _ in report.frames("front")]
    frames = report.frames("back")
    for native, index in zip(front, report.pairs("back"), strict=True):
        assert index is None if native < 11 else frames[index][1] == native - 11
