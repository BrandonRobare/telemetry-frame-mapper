"""The six cameras' layout without GPS.

Made-up poses and points, made-up telemetry and pictures, a stand-in ``colmap``. No recording.
"""

# ruff: noqa: F811 - the fixtures are imported, then named as arguments

import json
import os
import shutil
import sqlite3
import subprocess
import sys
from contextlib import nullcontext
from dataclasses import replace
from itertools import pairwise

import cv2
import numpy as np
import pytest
from PIL import Image

from backend.services.tesla import inventory, visual_rig
from backend.services.tesla.inventory import ROLES
from tests.backend import test_tesla_sync as world_of

MOMENTS = [f"{n:06d}" for n in range(40)]
UNIT = 3.7  # metres in one unit of the made-up model
# Degrees right of forward, and metres right, down, forward of the front camera.
CAR = {
    "front": (0, (0.0, 0.0, 0.0)),
    "back": (180, (0.0, 0.5, -3.4)),
    "left_repeater": (-142, (-0.9, 0.6, -0.1)),
    "right_repeater": (142, (0.9, 0.6, -0.1)),
    "left_pillar": (-70, (-0.8, 0.05, -1.6)),
    "right_pillar": (70, (0.8, 0.05, -1.6)),
}
WIDTH, HEIGHT = 1448, 938
FOCAL = {"front": 1840, "back": 455, "left_repeater": 1060, "right_repeater": 1060}


def yaw(degrees: float) -> np.ndarray:
    """Camera-from-base rotation of a camera turned right by ``degrees`` (x right, z forward)."""
    h = np.radians(degrees)
    return np.array([[np.cos(h), 0, -np.sin(h)], [0, 1, 0], [np.sin(h), 0, np.cos(h)]])


def quaternion(m: np.ndarray) -> np.ndarray:
    w = np.sqrt(max(0, 1 + np.trace(m))) / 2
    if w > 1e-6:
        return np.array(
            [w, *np.array([m[2, 1] - m[1, 2], m[0, 2] - m[2, 0], m[1, 0] - m[0, 1]]) / (4 * w)]
        )
    axis = np.sqrt(np.clip((np.diag(m) + 1) / 2, 0, 1))
    return np.array([0, *axis])


def drive(moments=len(MOMENTS), step=1.0, turn=1.5, speeds=None):
    """(centre in metres, heading in degrees, metres driven) at each moment."""
    at, driven, out = np.zeros(3), 0.0, []
    for n in range(moments):
        heading = turn * n
        length = step if speeds is None else speeds[n]
        if n:
            at = at + length * yaw(heading)[2]
            driven += length
        out.append((at, heading, driven))
    return out


def rig_model(
    path=None,
    moments=MOMENTS,
    car=CAR,
    path_of=None,
    drifting=None,
    far=30.0,
    seen=90,
    error=0.6,
    focal=None,
    roles=ROLES,
    seed=1,
    unit=UNIT,
    groups=None,
):
    """A six-camera rig driven along a curve, written as a COLMAP text model and read back."""
    rng = np.random.default_rng(seed)
    path_of = path_of or drive(len(moments))
    focal = {**FOCAL, **(focal or {})}
    centres = np.array([c for c, _, _ in path_of])
    low, high = centres.min(0) - far, centres.max(0) + far
    points = rng.uniform(low, high, (6000, 3))
    points[:, 1] = rng.uniform(-3, 2, len(points))
    cameras, images, tracks = [], [], [[] for _ in points]
    for number, role in enumerate(roles, 1):
        f = focal.get(role, 1020)
        cameras.append(f"{number} OPENCV {WIDTH} {HEIGHT} {f} {f} 724 469 -0.1 0.02 0 0")
        angle, offset = car[role]
        for k, moment in enumerate(moments):
            centre, heading, _ = path_of[k]
            base = yaw(heading)
            extra, shift = drifting(role, k) if drifting else (0, np.zeros(3))
            r = yaw(angle + extra) @ base
            c = centre + base.T @ (np.array(offset) + shift)
            t = -r @ c / unit
            xyz = points @ r.T + t * unit
            depth = xyz[:, 2]
            ok = (depth > 1) & (depth < far)
            ok &= np.abs(xyz[:, 0] * f) < depth * WIDTH / 2
            ok &= np.abs(xyz[:, 1] * f) < depth * HEIGHT / 2
            if groups:
                ok &= groups(role, points)
            picked = np.flatnonzero(ok)
            picked = rng.permutation(picked)[:seen]
            image = len(images) // 2 + 1
            for index, point in enumerate(picked):
                tracks[point].append((image, index))
            q = " ".join(map(str, quaternion(r)))
            images.append(f"{image} {q} {' '.join(map(str, t))} {number} {role}/{moment}.jpg")
            images.append(" ".join(f"0 0 {p + 1}" for p in picked))
    rows = [
        f"{n + 1} {' '.join(map(str, p / unit))} 9 9 9 {error * rng.uniform(0.5, 1.5)} "
        + " ".join(f"{i} {j}" for i, j in track)
        for n, (p, track) in enumerate(zip(points, tracks, strict=True))
        if len(track) > 1
    ]
    (path / "cameras.txt").write_text("\n".join(cameras) + "\n")
    (path / "images.txt").write_text("\n".join(images) + "\n")
    (path / "points3D.txt").write_text("\n".join(rows) + "\n")
    return visual_rig.read_text_model(path)


def travelled(path_of=None, moments=MOMENTS):
    return {m: d for m, (_, _, d) in zip(moments, path_of or drive(len(moments)), strict=True)}


def judge(models, **changes):
    given = {"moments": MOMENTS, "travelled": travelled()} | changes
    return visual_rig.check(models, **given)


def codes(found):
    return {r.code for r in found.reasons}


# --- the check -------------------------------------------------------------------------------


def test_a_good_model_with_the_same_picture_name_in_every_camera_is_accepted(tmp_path):
    model = rig_model(tmp_path)
    assert sum(name.endswith("/000000.jpg") for name in model.images) == 6

    found = judge([model])

    assert found.accepted, found.reasons
    assert found.scale_source == "speed"
    assert found.scale == pytest.approx(UNIT, rel=0.02)


def test_a_known_point_reprojects_through_the_camera_from_rig_pose(tmp_path):
    """Pins the quaternion order and the camera-from-rig direction, not only a round trip."""
    model = rig_model(tmp_path)
    layout = visual_rig.layout_from_model(model, travelled=travelled())
    point = np.array([-6.0, 0.5, 12.0]) / UNIT  # ahead and left of the first moment
    front_r, front_t, _ = model.images["front/000000.jpg"]
    in_front = front_r @ point + front_t
    for role in ("left_pillar", "right_repeater", "back"):
        camera = layout.cameras[role]
        rotation = visual_rig.rotation(camera.rotation)
        predicted = rotation @ (in_front * UNIT) + np.array(camera.translation)
        angle, offset = CAR[role]
        expected = yaw(angle) @ (point * UNIT - np.array(offset))
        assert predicted == pytest.approx(expected, abs=0.02)
    assert visual_rig.rotation((np.cos(0.5), 0, np.sin(0.5), 0))[0, 2] == pytest.approx(np.sin(1))


def test_without_a_speed_the_scale_is_unknown_and_never_metres(tmp_path):
    found = judge([rig_model(tmp_path)], travelled=None)

    assert found.accepted, found.reasons
    assert found.scale is None and found.scale_source == "unknown"
    assert "path_m" not in found.numbers


def test_no_model_at_all_is_refused():
    assert codes(judge([])) == {"no_model"}


def test_mirrored_sides_are_refused(tmp_path):
    mirrored = {r: (-a, (-o[0], o[1], o[2])) for r, (a, o) in CAR.items()}

    found = judge([rig_model(tmp_path, car=mirrored)])

    assert "wrong_direction" in codes(found)


def test_a_camera_kilometres_away_is_refused(tmp_path):
    car = CAR | {"back": (180, (0.0, 0.5, -4000.0))}
    for given in (travelled(), None):
        assert "camera_far" in codes(judge([rig_model(tmp_path, car=car)], travelled=given))


@pytest.mark.parametrize(
    "drifting",
    [
        lambda role, k: (0.25 * k if role == "back" else 0, np.zeros(3)),
        lambda role, k: (0, np.array([0.05 * k if role == "back" else 0, 0, 0])),
    ],
    ids=["turns", "slides"],
)
def test_a_layout_that_drifts_is_refused(tmp_path, drifting):
    assert "layout_drifts" in codes(judge([rig_model(tmp_path, drifting=drifting)]))


def test_the_largest_model_without_a_required_camera_is_refused(tmp_path):
    five = [r for r in ROLES if r != "back"]
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    big = rig_model(tmp_path / "a", roles=five)
    small = rig_model(tmp_path / "b", roles=["back"], moments=MOMENTS[:5])

    found = judge([small, big])

    assert "missing_camera" in codes(found) and not found.accepted
    assert any("back" in r.message for r in found.reasons)


def test_two_groups_that_do_not_join_are_refused(tmp_path):
    front = ("front", "left_pillar", "right_pillar")

    def apart(role, points):
        return (np.arange(len(points)) % 2 == 0) == (role in front)

    assert "split" in codes(judge([rig_model(tmp_path, groups=apart)]))


def test_missing_moments_are_refused(tmp_path):
    found = judge([rig_model(tmp_path, moments=MOMENTS[:30])])

    assert "missing_moments" in codes(found)


def test_standing_still_is_refused(tmp_path):
    still = drive(step=0.0, turn=0.0)
    for given in (travelled(still), None):
        found = judge([rig_model(tmp_path, path_of=still)], travelled=given)
        assert "not_moving" in codes(found)


def test_a_straight_line_past_only_distant_things_is_refused(tmp_path):
    straight = drive(turn=0.0)

    found = judge(
        [rig_model(tmp_path, path_of=straight, far=3000.0)], travelled=travelled(straight)
    )

    assert "no_parallax" in codes(found)


def test_a_dark_window_with_hardly_any_matches_is_refused(tmp_path):
    assert "few_matches" in codes(judge([rig_model(tmp_path, seen=5)]))


def test_large_residuals_and_impossible_camera_values_are_refused(tmp_path):
    model = rig_model(tmp_path, error=4.0, focal={"back": 90000})

    assert {"residuals", "camera_values"} <= codes(judge([model]))


def test_numbers_that_are_not_finite_are_refused(tmp_path):
    model = rig_model(tmp_path)
    r, _, camera = model.images["front/000003.jpg"]
    model.images["front/000003.jpg"] = (r, np.array([np.nan, 0, 0]), camera)

    assert "invalid_numbers" in codes(judge([model]))


def test_a_speed_that_disagrees_with_the_path_is_refused(tmp_path):
    speeds = np.random.default_rng(3).uniform(0.4, 2.0, len(MOMENTS))
    model = rig_model(tmp_path, path_of=drive(speeds=speeds))

    assert judge([model], travelled=travelled(drive(speeds=speeds))).accepted
    other = travelled(drive(speeds=speeds[::-1]))
    assert codes(judge([model], travelled=other)) == {"speed_disagrees"}


def test_several_faults_give_several_reasons(tmp_path):
    car = CAR | {"back": (90, (0.0, 0.5, -4000.0))}
    model = rig_model(tmp_path, car=car, error=4.0, moments=MOMENTS[:30])

    found = judge([model])

    wanted = {"missing_moments", "camera_far", "wrong_direction", "residuals"}
    assert wanted <= codes(found)
    assert all(r.message.endswith(".") for r in found.reasons)


# --- the layout ------------------------------------------------------------------------------


def test_the_layout_is_the_pose_most_moments_agree_on(tmp_path):
    def wrong_at_first(role, k):
        return (40 if role == "back" and k < 8 else 0, np.zeros(3))

    layout = visual_rig.layout_from_model(
        rig_model(tmp_path, drifting=wrong_at_first), travelled=travelled()
    )

    assert layout.scale_source == "speed"
    assert layout.cameras["front"].translation == (0.0, 0.0, 0.0)
    for role, (angle, offset) in CAR.items():
        camera = layout.cameras[role]
        assert visual_rig.rotation(camera.rotation) == pytest.approx(yaw(angle), abs=0.01)
        assert camera.translation == pytest.approx(-yaw(angle) @ np.array(offset), abs=0.05)
    config = visual_rig.rig_config(layout)[0]["cameras"]
    assert config[0]["image_prefix"] == "front/" and config[0]["ref_sensor"] is True
    assert "cam_from_rig_rotation" not in config[0]
    assert len(config) == 6 and len(config[1]["camera_params"]) == 8


def refused(model, **given):
    with pytest.raises(visual_rig.RigRefused) as caught:
        visual_rig.layout_from_model(model, travelled=travelled(), **given)
    return {r.code for r in caught.value.reasons}


def half(role, k):
    """The back camera sits one way in half of the moments and another way in the rest."""
    return (40 if role == "back" and k % 2 else 0, np.zeros(3))


def test_a_layout_without_a_clear_majority_is_refused(tmp_path):
    assert refused(rig_model(tmp_path, drifting=half)) == {"no_majority"}


def test_a_layout_needs_every_camera_and_a_turn(tmp_path):
    (tmp_path / "a").mkdir()
    five = rig_model(tmp_path / "a", roles=[r for r in ROLES if r != "back"])
    assert refused(five) == {"missing_camera"}
    straight = drive(turn=0.0)
    assert refused(rig_model(tmp_path, path_of=straight)) == {"no_turn"}


def test_a_layout_keeps_each_cameras_lens_and_without_a_speed_has_no_metres(tmp_path):
    model = rig_model(tmp_path)

    layout = visual_rig.layout_from_model(model)

    assert layout.scale_source == "unknown"
    for number, role in enumerate(ROLES, 1):
        camera = layout.cameras[role]
        assert camera.params == tuple(model.cameras[number][3])
        angle, offset = CAR[role]
        in_units = -yaw(angle) @ np.array(offset) / UNIT
        assert camera.translation == pytest.approx(in_units, abs=0.02)
    assert len({c.params for c in layout.cameras.values()}) > 1


# --- staging ---------------------------------------------------------------------------------


def picture_of(native, size):
    """The stand-in decoder's picture of a frame: no two frames look alike."""
    picture = np.random.default_rng(native).integers(0, 255, (size[1], size[0]), np.uint8)
    picture[-size[1] // 4 :] = 40  # the car's own body
    return picture


def recorded(tmp_path, monkeypatch, speed=8.0, still=False, roles=ROLES, length=600, cams=None):
    """An aligned made-up window of a car at ``speed``, with a stand-in decoder."""
    world = world_of.World()
    world.channels["speed_mps"] = (
        0.0 if speed in (0, None) else 1.0,
        speed or 0.0,
        world.channels["speed_mps"][2],
    )
    cameras = cams or {role: world_of.Cam(0, length) for role in roles}
    manifest, evidence = world_of.capture(world, cameras)
    if speed is None:
        clips = tuple(
            replace(
                c,
                telemetry=replace(
                    c.telemetry,
                    samples=tuple(replace(s, speed_mps=None) for s in c.telemetry.samples),
                ),
            )
            for c in evidence.clips
        )
        evidence = replace(evidence, clips=clips)
    report = world_of.align(manifest, evidence)
    files = {c.clip_id: tmp_path / c.name for g in manifest.groups for c in g.clips}

    def decode(path, clip, natives, size, folder, cancel):
        out = []
        for native in natives:
            out.append(folder / f"{len(out):06d}.jpg")
            Image.fromarray(picture_of(1 if still else native, size)).save(out[-1], quality=95)
        return out

    monkeypatch.setattr(visual_rig, "_decode", decode)
    monkeypatch.setattr(visual_rig, "verified", lambda *a: nullcontext())
    monkeypatch.setattr(visual_rig, "MAX_WIDTH", 96)
    return manifest, report, evidence, files


def test_staging_writes_the_same_name_in_every_camera_and_a_way_back(tmp_path, monkeypatch):
    given = recorded(tmp_path, monkeypatch)
    out = tmp_path / "attempt-1"

    staged = visual_rig.stage(*given, out)

    names = {role: sorted(p.name for p in (out / "rig" / role).iterdir()) for role in ROLES}
    assert len(set(map(tuple, names.values()))) == 1 and len(names["front"]) >= 60
    source = json.loads((out / "source.json").read_text())
    assert source["roles"] == list(ROLES) and source["sync_digest"] == given[1].digest
    moment = source["moments"][3]
    assert f"{moment['sync_id']}.jpg" == names["front"][3]
    clip_id, native, drive_us = given[1].frames("front")[
        next(i for i, f in enumerate(given[1].frames("front")) if f[2] == moment["drive_us"])
    ]
    assert moment["cameras"]["front"] == {
        "clip_id": clip_id,
        "native": native,
        "drive_us": drive_us,
    }
    steps = [b["travelled_m"] - a["travelled_m"] for a, b in pairwise(source["moments"])]
    assert np.median(steps) == pytest.approx(8.0 / 4, rel=0.15)
    assert staged.moments == [m["sync_id"] for m in source["moments"]]
    assert staged.travelled[moment["sync_id"]] == moment["travelled_m"]
    mask = np.array(Image.open(out / "masks" / "back" / f"{names['back'][0]}.png"))
    assert mask[-2].max() == 0 and mask[:30].min() == 255
    text = (out / "source.json").read_text()
    assert str(tmp_path) not in text and "latitude" not in text


def test_staging_without_a_speed_records_that(tmp_path, monkeypatch):
    staged = visual_rig.stage(*recorded(tmp_path, monkeypatch, speed=None), tmp_path / "a")

    assert staged.travelled is None
    assert json.loads((tmp_path / "a" / "source.json").read_text())["speed"] == "unknown"


def stage_codes(tmp_path, given, **changes):
    with pytest.raises(visual_rig.RigRefused) as caught:
        visual_rig.stage(*given, tmp_path / "out", **changes)
    assert not (tmp_path / "out").exists()
    assert not [p for p in tmp_path.iterdir() if p.name.startswith(".")]
    return {r.code for r in caught.value.reasons}


def test_every_staged_picture_is_the_frame_its_source_map_names(tmp_path, monkeypatch):
    # Each camera starts at another frame, so the same moment has another native ID in each.
    cams = {role: world_of.Cam(7 * n, 600) for n, role in enumerate(ROLES)}
    manifest, report, evidence, files = recorded(tmp_path, monkeypatch, cams=cams)

    visual_rig.stage(manifest, report, evidence, files, tmp_path / "out")

    owner = {c.clip_id: c.role for g in manifest.groups for c in g.clips}
    moments = json.loads((tmp_path / "out" / "source.json").read_text())["moments"]
    seen = set()
    for moment in moments:
        for role, camera in moment["cameras"].items():
            clip_id, native = camera["clip_id"], camera["native"]
            assert owner[clip_id] == role and (clip_id, native) not in seen
            seen.add((clip_id, native))
            path = tmp_path / "out" / "rig" / role / f"{moment['sync_id']}.jpg"
            staged = np.asarray(Image.open(path), dtype=float)
            wanted = picture_of(native, staged.shape[::-1])
            assert np.abs(staged - wanted).mean() < 20, (role, moment["sync_id"])
        first = moment["cameras"]["front"]["native"]
        assert moment["cameras"]["right_repeater"]["native"] != first
    assert len(seen) == len(moments) * len(ROLES)


def test_staging_refuses_a_camera_that_missed_too_many_moments(tmp_path, monkeypatch):
    cams = {role: world_of.Cam(0, 600) for role in ROLES}
    cams["back"].drop = tuple(n for n in range(600) if n % 30 < 12)  # short, frequent holes
    given = recorded(tmp_path, monkeypatch, cams=cams)

    assert stage_codes(tmp_path, given) == {"too_few_moments"}


def test_staging_refuses_a_window_without_its_own_evidence_and_files(tmp_path, monkeypatch):
    manifest, report, evidence, files = recorded(tmp_path, monkeypatch)
    other = replace(evidence, manifest_digest="0" * 64)

    for proof in (None, other):
        assert stage_codes(tmp_path, (manifest, report, proof, files)) == {"stale_window"}
    gone = dict(list(files.items())[1:])
    assert stage_codes(tmp_path, (manifest, report, evidence, gone)) == {"file_missing"}


def test_a_speed_known_for_too_few_frames_gives_no_metres(tmp_path, monkeypatch):
    manifest, report, evidence, files = recorded(tmp_path, monkeypatch)
    clips = tuple(
        replace(
            c,
            telemetry=replace(
                c.telemetry,
                samples=tuple(
                    replace(s, speed_mps=None) if n % 10 == 0 else s
                    for n, s in enumerate(c.telemetry.samples)
                ),
            ),
        )
        for c in evidence.clips
    )

    staged = visual_rig.stage(
        manifest, report, replace(evidence, clips=clips), files, tmp_path / "out"
    )

    assert staged.travelled is None
    source = json.loads((tmp_path / "out" / "source.json").read_text())
    assert source["speed"] == "unknown"
    assert {m["travelled_m"] for m in source["moments"]} == {None}


@pytest.mark.parametrize("speed,still", [(0, False), (None, True)], ids=["speed", "pictures"])
def test_staging_refuses_a_car_that_stands(tmp_path, monkeypatch, speed, still):
    given = recorded(tmp_path, monkeypatch, speed=speed, still=still)

    assert stage_codes(tmp_path, given) == {"not_moving"}


def test_staging_refuses_a_missing_camera_and_accepts_the_asked_ones(tmp_path, monkeypatch):
    given = recorded(tmp_path, monkeypatch, roles=world_of.FOUR)

    assert stage_codes(tmp_path, given) == {"missing_camera"}
    visual_rig.stage(*given, tmp_path / "four", roles=world_of.FOUR)


def test_staging_refuses_a_blocked_window(tmp_path, monkeypatch):
    manifest, _, evidence, files = recorded(tmp_path, monkeypatch)
    report = world_of.align(manifest, None)

    assert "window_blocked" in stage_codes(tmp_path, (manifest, report, evidence, files))


def test_staging_never_reuses_a_folder_and_cancel_leaves_nothing(tmp_path, monkeypatch):
    given = recorded(tmp_path, monkeypatch)
    (tmp_path / "taken").mkdir()
    with pytest.raises(visual_rig.RigRefused):
        visual_rig.stage(*given, tmp_path / "taken")
    assert not list((tmp_path / "taken").iterdir())
    calls = iter([False, False, True])
    with pytest.raises(inventory.InspectionCancelled):
        visual_rig.stage(*given, tmp_path / "out", cancel=lambda: next(calls, True))
    assert not (tmp_path / "out").exists()
    assert not [p for p in tmp_path.iterdir() if p.name.startswith(".")]


def test_the_decoder_asks_for_exactly_the_wanted_frames(tmp_path, monkeypatch):
    seen = []

    def run(argv, cancel, timeout_s):
        seen.append(argv)
        for n in range(2):
            (tmp_path / f"{n:06d}.jpg").write_bytes(b"x")

    monkeypatch.setattr(inventory, "_run", run)
    monkeypatch.setattr(visual_rig.shutil, "which", lambda name: f"/bin/{name}")
    manifest, _ = world_of.capture(world_of.World(), {"front": world_of.Cam(0, 100)})
    clip = manifest.groups[0].clips[0]

    out = visual_rig._decode(tmp_path / "a.mp4", clip, [3, 9], (96, 62), tmp_path, lambda: False)

    assert [p.name for p in out] == ["000000.jpg", "000001.jpg"]
    assert "select='(eq(n\\,3)+eq(n\\,9))',scale=96:62:flags=area" in seen[0]
    with pytest.raises(visual_rig.RigRefused):
        visual_rig._decode(tmp_path / "a.mp4", clip, [1, 2, 3], (96, 62), tmp_path, lambda: False)


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_a_whole_minute_of_moments_is_within_what_ffmpeg_can_parse(tmp_path):
    video = tmp_path / "made-up.mp4"
    source = "testsrc2=size=160x120:rate=36"
    argv = ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", source, "-frames:v", "960", str(video)]
    subprocess.run(argv, check=True)
    manifest, _ = world_of.capture(world_of.World(), {"front": world_of.Cam(0, 100)})
    (tmp_path / "out").mkdir()
    natives = list(range(0, 960, 4))  # MAX_MOMENTS of them

    out = visual_rig._decode(
        video, manifest.groups[0].clips[0], natives, (80, 60), tmp_path / "out", lambda: False
    )

    assert len(out) == len(natives) == visual_rig.MAX_MOMENTS


# --- pairs and commands ----------------------------------------------------------------------


def test_pairs_are_neighbours_in_time_and_overlapping_cameras_only():
    found = visual_rig.pairs(ROLES, MOMENTS)

    assert len(found) == len(set(found)) < 40 * len(MOMENTS) * len(ROLES)
    assert ("front/000000.jpg", "front/000001.jpg") in found
    assert ("front/000000.jpg", "front/000030.jpg") in found
    assert ("front/000000.jpg", "front/000039.jpg") not in found
    assert ("front/000010.jpg", "left_pillar/000008.jpg") in found
    assert not any(a.startswith("front/") and b.startswith("back/") for a, b in found)
    assert not any("pillar" in a + b for a, b in visual_rig.pairs(world_of.FOUR, MOMENTS))


OPTIONS = sorted({o for options in visual_rig.NEEDED.values() for o in options})
STAND_IN = """#!{python}
import json, os, pathlib, sys, time
args = sys.argv[1:]
here = pathlib.Path(__file__).parent
config = json.loads((here / "stand-in.json").read_text())
if args[-1] == "-h":
    print("COLMAP 4.2.1")
    for option in config["options"]:
        print("  --" + option + " arg")
    sys.exit(0)
with (here / "calls.jsonl").open("a") as calls:
    calls.write(json.dumps(args) + chr(10))
if args[0] == config.get("fail"):
    print("it broke here", file=sys.stderr)
    sys.exit(1)
if args[0] == config.get("sleep"):
    (here / "pid").write_text(str(os.getpid()))
    (here / "pid").rename(here / "started")
    time.sleep(60)
if args[0] in ("mapper", "global_mapper"):
    out = pathlib.Path(args[args.index("--output_path") + 1]) / "0"
    out.mkdir(parents=True)
    seed = [args[n + 1] for n, a in enumerate(args) if a.endswith("Mapper.random_seed")][0]
    bad = int(seed) in config.get("bad_seeds", [])
    for name in ("cameras.txt", "images.txt", "points3D.txt"):
        (out / name).write_text((here / ("bad" if bad else "model") / name).read_text())
if args[0] == "image_undistorter":
    given = dict(zip(args[1::2], args[2::2]))
    out = pathlib.Path(given["--output_path"]) / "sparse"
    out.mkdir()
    for name in ("cameras.txt", "images.txt", "points3D.txt"):
        text = (pathlib.Path(given["--input_path"]) / name).read_text()
        if name == "cameras.txt":
            rows = [line.split()[0] for line in text.splitlines() if line[0] != "#"]
            text = "".join(n + " PINHOLE 1600 1000 900 900 800 500" + chr(10) for n in rows)
        (out / name).write_text(text)
"""


@pytest.fixture
def colmap(tmp_path, monkeypatch):
    """A stand-in ``colmap`` that records its arguments and writes a made-up model."""
    if sys.platform == "win32":
        pytest.skip("the stand-in is a script with a shebang line")
    home = tmp_path / "bin"
    (home / "model").mkdir(parents=True)
    rig_model(home / "model")
    (home / "bad").mkdir()
    rig_model(home / "bad", drifting=half)
    exe = home / "colmap"
    exe.write_text(STAND_IN.format(python=sys.executable))
    exe.chmod(0o755)
    monkeypatch.setenv("PATH", f"{home}{os.pathsep}{os.environ['PATH']}")

    def configure(**given):
        (home / "stand-in.json").write_text(json.dumps({"options": OPTIONS} | given))

    def calls():
        lines = (home / "calls.jsonl").read_text().splitlines()
        return [json.loads(line) for line in lines]

    configure()
    configure.calls, configure.home = calls, home
    return configure


@pytest.fixture
def staged(tmp_path):
    out = tmp_path / "stage"
    out.mkdir()
    moments = [{"sync_id": m, "travelled_m": d} for m, d in travelled().items()]
    (out / "source.json").write_text(json.dumps({"roles": list(ROLES), "moments": moments}))
    return out


def test_calibrate_runs_a_plain_solve_and_reads_the_layout(tmp_path, colmap, staged):
    layout = visual_rig.calibrate(staged, tmp_path / "run")

    assert layout.scale_source == "speed" and set(layout.cameras) == set(ROLES)
    calls = colmap.calls()
    assert [c[0] for c in calls] == [
        "feature_extractor",
        "matches_importer",
        "mapper",
        "model_converter",
    ]
    extract = dict(zip(calls[0][1::2], calls[0][2::2], strict=True))
    assert extract["--ImageReader.single_camera_per_folder"] == "1"
    assert extract["--ImageReader.camera_model"] == "OPENCV"
    assert extract["--ImageReader.mask_path"] == str(staged / "masks")
    assert extract["--FeatureExtraction.num_threads"] == "4"
    assert (tmp_path / "run" / "logs" / "mapper.log").exists()


def test_solve_gives_the_layout_to_the_rig_before_the_global_mapper(tmp_path, colmap, staged):
    layout = visual_rig.calibrate(staged, tmp_path / "first")
    (colmap.home / "calls.jsonl").unlink()

    models, verdict = visual_rig.solve(staged, layout, tmp_path / "run", threads=2)

    assert models and verdict.accepted
    calls = colmap.calls()
    assert [c[0] for c in calls] == [
        "feature_extractor",
        "rig_configurator",
        "matches_importer",
        "global_mapper",
        "model_converter",
    ]
    assert json.loads((tmp_path / "run" / "rig.json").read_text()) == visual_rig.rig_config(layout)
    assert calls[3][calls[3].index("--GlobalMapper.refine_sensor_from_rig") + 1] == "1"
    assert calls[3][calls[3].index("--GlobalMapper.num_threads") + 1] == "2"
    with pytest.raises(visual_rig.RigRefused):
        visual_rig.solve(staged, layout, tmp_path / "run")


def seeds(calls):
    return [c[c.index(o) + 1] for c in calls for o in c if o.endswith("Mapper.random_seed")]


def test_calibrate_tries_other_seeds_until_a_layout_is_found(tmp_path, colmap, staged):
    colmap(bad_seeds=[1, 2])

    assert set(visual_rig.calibrate(staged, tmp_path / "run").cameras) == set(ROLES)

    assert seeds(colmap.calls()) == ["1", "2", "3"]
    assert [c[0] for c in colmap.calls()].count("matches_importer") == 1

    with pytest.raises(visual_rig.RigRefused) as caught:
        visual_rig.calibrate(staged, tmp_path / "again", attempts=2)
    assert codes(caught.value) == {"no_majority"}


def test_calibrate_does_not_try_again_where_the_car_never_turned(tmp_path, colmap, staged):
    rig_model(colmap.home / "model", path_of=drive(turn=0.0))

    with pytest.raises(visual_rig.RigRefused) as caught:
        visual_rig.calibrate(staged, tmp_path / "run")

    assert codes(caught.value) == {"no_turn"}
    assert seeds(colmap.calls()) == ["1"]


def test_solve_tries_other_seeds_until_a_result_can_be_believed(tmp_path, colmap, staged):
    layout = visual_rig.calibrate(staged, tmp_path / "first")
    colmap(bad_seeds=[1, 2])
    (colmap.home / "calls.jsonl").unlink()

    models, verdict = visual_rig.solve(staged, layout, tmp_path / "run")

    assert verdict.accepted
    assert len(models[0].images) == len(MOMENTS) * len(ROLES)
    assert seeds(colmap.calls()) == ["1", "2", "3"]
    assert [c[0] for c in colmap.calls()].count("matches_importer") == 1


def test_solve_says_why_when_no_seed_gives_a_result_to_believe(tmp_path, colmap, staged):
    layout = visual_rig.calibrate(staged, tmp_path / "first")
    colmap(bad_seeds=[1, 2, 3])
    (colmap.home / "calls.jsonl").unlink()

    _, verdict = visual_rig.solve(staged, layout, tmp_path / "run", attempts=3)

    assert not verdict.accepted
    assert "layout_drifts" in codes(verdict)
    assert seeds(colmap.calls()) == ["1", "2", "3"]


def test_matching_uses_the_option_the_app_uses(tmp_path, colmap, staged, monkeypatch):
    monkeypatch.setattr(visual_rig, "cpu_options", lambda command: [f"--{command}.use_gpu", "0"])

    visual_rig.calibrate(staged, tmp_path / "run")

    assert "--matches_importer.use_gpu" in colmap.calls()[1]


def test_a_failed_step_says_which_and_why(tmp_path, colmap, staged):
    colmap(fail="matches_importer")

    with pytest.raises(RuntimeError, match="feature matching.*it broke here"):
        visual_rig.calibrate(staged, tmp_path / "run")

    assert [c[0] for c in colmap.calls()] == ["feature_extractor", "matches_importer"]


def test_cancel_stops_the_running_step(tmp_path, colmap, staged):
    colmap(sleep="mapper")

    with pytest.raises(inventory.InspectionCancelled):
        visual_rig.calibrate(staged, tmp_path / "run", cancel=(colmap.home / "started").exists)

    assert [c[0] for c in colmap.calls()][-1] == "mapper"
    with pytest.raises(ProcessLookupError):  # ended and reaped, not left running
        os.kill(int((colmap.home / "started").read_text()), 0)


def test_a_missing_option_is_named_before_anything_runs(tmp_path, colmap, staged):
    colmap(options=[o for o in OPTIONS if o != "GlobalMapper.refine_sensor_from_rig"])
    layout = visual_rig.Layout({}, "unknown")

    with pytest.raises(visual_rig.RigRefused) as caught:
        visual_rig.solve(staged, layout, tmp_path / "run")

    message = caught.value.reasons[0].message
    assert "global_mapper" in message and "--GlobalMapper.refine_sensor_from_rig" in message
    assert not (tmp_path / "run").exists()


def test_without_colmap_the_reason_says_so(tmp_path, monkeypatch, staged):
    monkeypatch.setenv("PATH", str(tmp_path))

    with pytest.raises(visual_rig.RigRefused, match="COLMAP is not installed"):
        visual_rig.calibrate(staged, tmp_path / "run")


def test_undistorting_moves_the_masks_with_the_pictures(tmp_path, colmap, staged):
    # The model's lens has k1 -0.1 and k2 0.02, a focal length of 1020 and its centre at 724, 469.
    x, y = -0.5, 0.3  # where the masked spot is, in front of the lens
    bent = 1 - 0.1 * (x * x + y * y) + 0.02 * (x * x + y * y) ** 2
    seen = int(1020 * x * bent + 724), int(1020 * y * bent + 469)
    mask = np.full((HEIGHT, WIDTH), 255, np.uint8)
    cv2.circle(mask, seen, 12, 0, -1)
    for role in ROLES:
        (staged / "masks" / role).mkdir(parents=True)
        for moment in MOMENTS:
            blank = mask if role == "left_pillar" else np.full_like(mask, 255)
            cv2.imwrite(str(staged / "masks" / role / f"{moment}.jpg.png"), blank)

    visual_rig.undistort(staged, colmap.home / "model", tmp_path / "out", threads=2)

    assert [c[0] for c in colmap.calls()] == ["image_undistorter", "model_converter"]
    given = dict(zip(colmap.calls()[0][1::2], colmap.calls()[0][2::2], strict=True))
    assert given["--image_path"] == str(staged / "rig")
    assert given["--input_path"] == str(colmap.home / "model")
    masks = tmp_path / "out" / "masks"
    assert len(list(masks.rglob("*.png"))) == len(MOMENTS) * len(ROLES)
    moved = cv2.imread(str(masks / "left_pillar" / f"{MOMENTS[3]}.jpg.png"), 0)
    assert moved.shape == (1000, 1600) and set(np.unique(moved)) == {0, 255}
    whole = cv2.imread(str(masks / "right_pillar" / f"{MOMENTS[3]}.jpg.png"), 0)
    # What the lens never saw is masked too, so compare with the same lens without a spot.
    spot = np.argwhere((moved == 0) & (whole == 255))
    assert spot.mean(0) == pytest.approx([900 * y + 500, 900 * x + 800], abs=1.5)

    with pytest.raises(visual_rig.RigRefused, match="another attempt"):
        visual_rig.undistort(staged, colmap.home / "model", tmp_path / "out")


def test_every_option_passed_to_colmap_was_probed_first(tmp_path, colmap, staged):
    layout = visual_rig.calibrate(staged, tmp_path / "first")
    visual_rig.solve(staged, layout, tmp_path / "run")
    for role in ROLES:
        (staged / "masks" / role).mkdir(parents=True)
        for moment in MOMENTS:
            mask = np.zeros((HEIGHT, WIDTH), np.uint8)
            cv2.imwrite(str(staged / "masks" / role / f"{moment}.jpg.png"), mask)
    visual_rig.undistort(staged, colmap.home / "model", tmp_path / "out")

    ran = set()
    for command, *args in colmap.calls():
        passed = {a[2:] for a in args if a.startswith("--") and not a.endswith(".use_gpu")}
        assert passed <= set(visual_rig.NEEDED[command]), command
        ran.add(command)
    assert ran == set(visual_rig.NEEDED)


# --- the installed COLMAP --------------------------------------------------------------------


@pytest.fixture
def installed_colmap():
    if shutil.which("colmap") is None:
        pytest.skip("needs COLMAP")
    try:
        visual_rig.require_colmap(*visual_rig.NEEDED)
    except visual_rig.RigRefused as exc:
        pytest.skip(f"this COLMAP cannot run the rig: {exc}")


def test_the_installed_colmap_takes_the_rig_with_one_camera_per_folder(tmp_path, installed_colmap):
    stage, roles = tmp_path / "stage", ("front", "back")
    moments = MOMENTS[:3]
    for role in roles:
        (stage / "rig" / role).mkdir(parents=True)
        (stage / "masks" / role).mkdir(parents=True)
        for n, moment in enumerate(moments):
            noise = np.random.default_rng(n).integers(0, 255, (30, 40), np.uint8)
            picture = cv2.resize(noise, (320, 240), interpolation=cv2.INTER_CUBIC)
            cv2.imwrite(str(stage / "rig" / role / f"{moment}.jpg"), picture)
            white = np.full((240, 320), 255, np.uint8)
            cv2.imwrite(str(stage / "masks" / role / f"{moment}.jpg.png"), white)
    rows = [{"sync_id": m, "travelled_m": None} for m in moments]
    (stage / "source.json").write_text(json.dumps({"roles": list(roles), "moments": rows}))

    visual_rig._match(stage, tmp_path / "run", visual_rig.typical_layout(stage), lambda: False, 2)

    database = sqlite3.connect(tmp_path / "run" / "database.db")
    try:
        cameras = database.execute("SELECT camera_id, params FROM cameras").fetchall()
        rigs = database.execute("SELECT COUNT(*) FROM rigs").fetchone()[0]
        others = database.execute("SELECT COUNT(*) FROM rig_sensors").fetchone()[0]
        frames = database.execute("SELECT COUNT(*) FROM frames").fetchone()[0]
    finally:
        database.close()
    assert len(cameras) == 2 and (rigs, others, frames) == (1, 1, len(moments))
    focal = sorted(np.frombuffer(params, "<f8")[0] for _, params in cameras)
    assert focal == pytest.approx([0.314 * 320, 1.264 * 320])


def test_the_installed_colmap_moves_pictures_lenses_and_masks_together(tmp_path, installed_colmap):
    width, height, spot = 640, 480, (110, 90)
    stage, model = tmp_path / "stage", tmp_path / "model"
    model.mkdir()
    (stage / "rig" / "front").mkdir(parents=True)
    (stage / "masks" / "front").mkdir(parents=True)
    picture = np.full((height, width), 200, np.uint8)
    cv2.circle(picture, spot, 14, 0, -1)
    mask = np.where(picture < 100, 0, 255).astype(np.uint8)
    cv2.imwrite(str(stage / "rig" / "front" / "000000.jpg"), picture)
    cv2.imwrite(str(stage / "masks" / "front" / "000000.jpg.png"), mask)
    (model / "cameras.txt").write_text(
        f"1 OPENCV {width} {height} 400 400 320 240 -0.25 0.05 0 0\n"
    )
    (model / "images.txt").write_text("1 1 0 0 0 0 0 0 1 front/000000.jpg\n\n")
    (model / "points3D.txt").write_text("")

    visual_rig.undistort(stage, model, tmp_path / "out", threads=2)

    flat = visual_rig.read_text_model(tmp_path / "out" / "sparse")
    assert flat.cameras[1][0] == "PINHOLE"
    size = flat.cameras[1][2], flat.cameras[1][1]
    image = cv2.imread(str(tmp_path / "out" / "images" / "front" / "000000.jpg"), 0)
    moved = cv2.imread(str(tmp_path / "out" / "masks" / "front" / "000000.jpg.png"), 0)
    assert image.shape == moved.shape == size
    # The dark spot in the picture and the hole in the mask are the same place. A lens that
    # saw nothing is black and masked too, so look around the spot only.
    fx, fy, cx, cy = flat.cameras[1][3]
    x, y = (spot[0] - 320) / 400, (spot[1] - 240) / 400
    for _ in range(30):  # undo k1 and k2
        bent = 1 - 0.25 * (x * x + y * y) + 0.05 * (x * x + y * y) ** 2
        x, y = (spot[0] - 320) / 400 / bent, (spot[1] - 240) / 400 / bent
    at = int(fy * y + cy), int(fx * x + cx)
    near = slice(at[0] - 30, at[0] + 30), slice(at[1] - 30, at[1] + 30)
    dark, hole = np.argwhere(image[near] < 100), np.argwhere(moved[near] == 0)
    assert len(dark) > 300
    assert hole.mean(0) == pytest.approx(dark.mean(0), abs=1.0)
    assert dark.mean(0) == pytest.approx([30, 30], abs=2.0)


def test_the_typical_layout_looks_where_a_teslas_cameras_do(tmp_path):
    (tmp_path / "source.json").write_text(json.dumps({"roles": list(ROLES), "moments": []}))
    for role in ROLES:
        (tmp_path / "rig" / role).mkdir(parents=True)
        cv2.imwrite(str(tmp_path / "rig" / role / "000000.jpg"), np.zeros((938, 1448, 3), np.uint8))
    layout = visual_rig.typical_layout(tmp_path)

    assert layout.cameras.keys() == set(ROLES)
    for role, camera in layout.cameras.items():
        turn = visual_rig.rotation(np.array(camera.rotation))
        ahead = turn[2]  # in the front camera's axes: right, down, forward
        yaw = np.degrees(np.arctan2(ahead[0], ahead[2])) - visual_rig.NOMINAL_YAW[role]
        assert abs((yaw + 180) % 360 - 180) < 1e-6
        assert turn[1, 1] > 0.8  # upright
        assert ahead[1] >= 0  # level or looking down at the road
        centre = -turn.T @ np.array(camera.translation)
        np.testing.assert_allclose(centre, visual_rig.TYPICAL[role][2], atol=1e-9)
        assert camera.params[2:4] == (724, 469)
    front = layout.cameras["front"]
    assert front.rotation == (1, 0, 0, 0) and front.translation == (0, 0, 0)
    np.testing.assert_allclose(front.params[:2], 1830, atol=1)
