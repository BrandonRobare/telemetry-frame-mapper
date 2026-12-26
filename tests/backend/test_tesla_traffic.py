"""Taking moving cars out of a scene's pictures. A made-up road and made-up cars; no recording, and
no weights: the detector is a stand-in, except for how its answer is read."""

import hashlib
import json
import shutil
import struct
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

from backend.services.colmap_io import read_images_bin
from backend.services.splat_backends import TrainerConfig
from backend.services.tesla import inventory, scene_input, traffic

RATE = 8
MOMENTS = 64
UNIT = 2.0  # metres
SPEED = 9.0
HEIGHT = 1.2  # of the front camera above the road
SIZE = 400, 240
LENS = 260.0, 260.0, 200.0, 100.0
# Yaw, and metres right of, below and ahead of the front camera.
CAMERAS = {"front": (0, (0, 0, 0)), "back": (180, (0, 0.4, -2.4)), "left": (-120, (-0.9, 0.3, 0))}
CONFIG = TrainerConfig(20_000, 2, 1, 1000, 500, 10_000)


def pose(role, moment):
    yaw, (x, y, z) = CAMERAS[role]
    h = np.radians(yaw)
    turn = np.array([[np.cos(h), 0, -np.sin(h)], [0, 1, 0], [np.sin(h), 0, np.cos(h)]])
    return turn, -turn @ (np.array([x, y, z + SPEED * moment / RATE]) / UNIT)


def body(across, along, length=4.5, width=1.8, height=1.5):
    """The corners of a car, in metres: y is down and the road is ``HEIGHT`` below the camera."""
    return np.array(
        [
            (across + x * width / 2, HEIGHT - y * height, along + z * length / 2)
            for x in (-1, 1)
            for y in (0, 1)
            for z in (-1, 1)
        ]
    )


def seen(role, moment, corners):
    """The box around them as a detector gives it, or None where the car is hardly in view."""
    turn, shift = pose(role, moment)
    at = corners / UNIT @ turn.T + shift
    if (at[:, 2] < 0.2).any():
        return None
    fx, fy, cx, cy = LENS
    u, v = (fx * at[:, 0] / at[:, 2] + cx) / SIZE[0], (fy * at[:, 1] / at[:, 2] + cy) / SIZE[1]
    whole = u.min(), v.min(), u.max(), v.max()
    left, top, right, bottom = map(float, np.clip(whole, 0, 1))
    if (right - left) * (bottom - top) < 0.4 * (whole[2] - whole[0]) * (whole[3] - whole[1]):
        return None
    return (left, top, right, bottom) if right - left > 0.01 else None


NAMES = [f"{role}/{m:06d}.jpg" for role in sorted(CAMERAS) for m in range(MOMENTS)]
TIMES = {name: int(name[-10:-4]) / RATE for name in NAMES}


def drive(*cars):
    """By picture, the boxes of ``cars``: functions of time that give a car's corners."""
    out = {}
    for name in NAMES:
        found = [seen(name.split("/")[0], int(name[-10:-4]), car(TIMES[name])) for car in cars]
        out[name] = [box for box in found if box]
    return out


def oncoming(time):
    return body(-3.5, 55 - 9 * time)


def parked(time):
    return body(3.2, 30)


def lorry(time):
    return body(3.5, 45, length=10, width=2.5, height=3.4)


@pytest.fixture
def folder(tmp_path):
    """What ``prepare`` leaves: grey pictures, their places, and points on the road and on a car."""
    out = tmp_path / "input"
    sparse = out / "sparse" / "0"
    sparse.mkdir(parents=True)
    images = {name: (pose(name.split("/")[0], int(name[-10:-4])), 1) for name in NAMES}
    scene_input._write_model(sparse, {1: (*SIZE, LENS)}, images)
    for name in NAMES:
        path = out / "images" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(path), np.full((SIZE[1], SIZE[0], 3), 120, np.uint8))
    write_points(sparse, [((0.5, HEIGHT, 0.3 * n), []) for n in range(250)])
    return out


def write_points(sparse, points):
    """``points`` are (metres, the numbers of the pictures that see it)."""
    data = struct.pack("<Q", len(points))
    for number, (at, pictures) in enumerate(points, 1):
        data += struct.pack("<QdddBBBd", number, *(np.array(at) / UNIT), 9, 9, 9, 0.5)
        data += struct.pack(f"<Q{2 * len(pictures)}i", len(pictures), *sum(pictures, ()))
    (sparse / "points3D.bin").write_bytes(data)


@pytest.fixture
def stages(folder, tmp_path):
    """The solved window at half the rate, whose names differ, and the dense one."""
    flat, solved, dense = (tmp_path / n for n in ("flat", "solved", "dense"))
    (flat / "sparse").mkdir(parents=True)
    names = {f"{r}/{m:06d}.jpg": (pose(r, 2 * m), 1) for r in CAMERAS for m in range(MOMENTS // 2)}
    scene_input._write_model(flat / "sparse", {1: (*SIZE, LENS)}, names)
    for out, count, rate in ((solved, MOMENTS // 2, RATE / 2), (dense, MOMENTS, RATE)):
        out.mkdir()
        rows = [
            {"sync_id": f"{m:06d}", "drive_us": 5_000_000 + round(1e6 * m / rate)}
            for m in range(count)
        ]
        (out / "source.json").write_text(json.dumps({"moments": rows}))
    return flat, solved, dense


# ---- which cars move ----


def test_an_oncoming_car_is_covered_in_every_camera_and_parked_ones_are_not(folder):
    moving, all_of = drive(oncoming), drive(oncoming, parked, lorry)
    hidden = traffic.covered(traffic.Road(folder), all_of, TIMES)

    with_it = [name for name in NAMES if moving[name]]
    assert {name.split("/")[0] for name in with_it} == set(CAMERAS)
    assert len(with_it) > 60
    assert [name for name in with_it if name not in hidden] == []
    for name in with_it:
        (left, top, right, bottom), boxes = moving[name][0], hidden[name]
        assert any(a <= left and b <= top and c >= right and d >= bottom for a, b, c, d in boxes), (
            name
        )
    # A picture may be covered where the car is about to come into view, but no more than that.
    assert len(hidden) < len(with_it) + 25


def test_parked_cars_and_a_long_lorry_we_pass_are_left_in(folder):
    assert traffic.covered(traffic.Road(folder), drive(parked, lorry), TIMES) == {}


@pytest.mark.parametrize("speed", [9.0, 7.0])
def test_a_car_going_our_way_moves_too(folder, speed):
    boxes = drive(lambda time: body(0, 25 + speed * time), parked)
    hidden = traffic.covered(traffic.Road(folder), boxes, TIMES)
    assert sum(name.startswith("front/") for name in hidden) > 40


def test_a_car_right_beside_us_is_covered_even_where_the_detector_misses_it(folder):
    boxes = drive(oncoming)
    near = [n for n in NAMES if boxes[n] and boxes[n][0][2] - boxes[n][0][0] > 0.35]
    assert near
    # What it hides is a small parked car behind it, which is found instead.
    behind = {}
    for name in near:
        (left, top, right, bottom), (w, h) = boxes[name][0], (0.03, 0.03)
        x, y = (left + right) / 2, (top + bottom) / 2
        behind[name] = [(x - w, y - h, x + w, y + h)]
    hidden = traffic.covered(traffic.Road(folder), {**boxes, **behind}, TIMES)
    for name in near:
        left, top, right, bottom = boxes[name][0]
        a, b, c, d = np.array(hidden[name]).T
        shared = min(right, c.max()) - max(left, a.min()), min(bottom, d.max()) - max(top, b.min())
        assert shared[0] * shared[1] > 0.8 * (right - left) * (bottom - top), name


def test_a_few_stray_sightings_are_no_car(folder):
    rng = np.random.default_rng(5)
    boxes = drive(parked)
    for name in rng.choice(NAMES, 25, replace=False):
        x, y = rng.uniform(0.1, 0.8), rng.uniform(0.5, 0.8)
        boxes[name] = [*boxes[name], (x, y, x + 0.1, y + 0.1)]
    assert traffic.covered(traffic.Road(folder), boxes, TIMES) == {}


def test_what_seems_to_move_a_short_way_only_is_left_in(folder):
    for seconds, moves in ((1.2, False), (2.5, True)):
        boxes = {n: b if TIMES[n] < seconds else [] for n, b in drive(oncoming).items()}
        assert bool(traffic.covered(traffic.Road(folder), boxes, TIMES)) is moves, seconds


def test_the_road_is_where_the_points_say_and_at_a_usual_height_without_them(folder):
    def height():
        road = traffic.Road(folder)
        return np.linalg.norm(road.road[0] - road.centres["front/000000.jpg"])

    assert height() == pytest.approx(HEIGHT, abs=0.02)
    write_points(folder / "sparse" / "0", [((9, 0, 0), [])])
    assert height() == pytest.approx(traffic.CAMERA_HEIGHT_M, abs=0.02)


# ---- taking them out ----


def painted(folder, boxes, seed):
    """Fill what the boxes hold with noise, losslessly enough that nothing around it changes."""
    rng = np.random.default_rng(seed)
    for name, found in boxes.items():
        path = folder / "images" / name
        picture = cv2.imread(str(path))
        for left, top, right, bottom in found:
            rows = slice(int(top * SIZE[1]), int(np.ceil(bottom * SIZE[1])))
            columns = slice(int(left * SIZE[0]), int(np.ceil(right * SIZE[0])))
            picture[rows, columns] = rng.integers(0, 255, picture[rows, columns].shape)
        cv2.imwrite(str(path.with_suffix(".png")), picture)
        path.with_suffix(".png").replace(path)  # read by content, not by name


def taken_out(folder, stages, tmp_path, monkeypatch, boxes, render=(0.1, 0.2, 0.3)):
    """Run ``remove`` with a detector that finds ``boxes``: (its answer, what was trained on)."""
    names, trained = iter(sorted(NAMES)), {}
    monkeypatch.setattr(traffic, "detect", lambda net, picture: boxes[next(names)])

    def train(source, ply, config, finished):
        listed = [i.name for i in read_images_bin(source / "sparse" / "0" / "images.bin")]
        assert listed == sorted(listed)
        held = listed[:: config.benchmark_test_every]
        for name in sorted(set(listed) - set(held)):
            trained[name] = (source / "images" / name).read_bytes()
        trained["held"] = held
        trained["config"] = config
        trained["points"] = (source / "sparse" / "0" / "points3D.bin").read_bytes()
        view = np.broadcast_to(np.array(render), (SIZE[1], SIZE[0], 3))  # r, g, b
        finished(SimpleNamespace(render=lambda index, held_out: view))

    work = tmp_path / "first"
    changed = traffic.remove(None, folder, *stages, work, CONFIG, train)
    assert not work.exists()
    return changed, trained


def test_nothing_a_moving_car_covered_reaches_either_training(
    folder, stages, tmp_path, monkeypatch
):
    boxes = drive(oncoming, parked)
    hidden = traffic.covered(traffic.Road(folder), boxes, TIMES)
    runs, original = [], shutil.copytree(folder, tmp_path / "original")
    for seed in (1, 2):
        shutil.rmtree(folder)
        shutil.copytree(original, folder)
        painted(folder, hidden, seed)
        before = {name: (folder / "images" / name).read_bytes() for name in NAMES}
        changed, trained = taken_out(folder, stages, tmp_path, monkeypatch, boxes)
        after = {name: (folder / "images" / name).read_bytes() for name in NAMES}
        assert changed == len(hidden) > 60
        assert [n for n in NAMES if n not in hidden and after[n] != before[n]] == []
        runs.append((before, trained, after))
    (painted_1, first_1, last_1), (painted_2, first_2, last_2) = runs
    assert all(painted_1[name] != painted_2[name] for name in hidden)  # the colours did differ
    assert first_1 == first_2
    assert last_1 == last_2

    # What is outside the boxes still counts: the comparison above can tell.
    corner = folder / "images" / next(iter(hidden))
    other = cv2.imread(str(original / "images" / next(iter(hidden))))
    other[:20, :20] = 255
    shutil.rmtree(folder)
    shutil.copytree(original, folder)
    cv2.imwrite(str(corner), other)
    taken_out(folder, stages, tmp_path, monkeypatch, boxes)
    assert corner.read_bytes() != last_1[next(iter(hidden))]


def test_the_first_scene_trains_on_every_picture_without_a_moving_car_and_only_those(
    folder, stages, tmp_path, monkeypatch
):
    boxes = drive(oncoming)
    hidden = traffic.covered(traffic.Road(folder), boxes, TIMES)
    for number, name in enumerate(NAMES):  # so that each picture can be told by its brightness
        grey = np.full((SIZE[1], SIZE[0], 3), number + 20, np.uint8)
        cv2.imwrite(str(folder / "images" / name), grey)
    originals = {(folder / "images" / n).read_bytes() for n in NAMES if n not in hidden}
    _, trained = taken_out(folder, stages, tmp_path, monkeypatch, boxes)
    config = trained["config"]
    assert (config.iterations, config.benchmark_heldout_split) == (traffic.FIRST_ITERATIONS, True)
    pictures = {v for k, v in trained.items() if k.endswith(".jpg")}
    assert pictures == originals

    filled = cv2.imread(str(folder / "images" / next(iter(hidden))))
    left, top, right, bottom = hidden[next(iter(hidden))][0]
    middle = filled[int((top + bottom) / 2 * SIZE[1]), int((left + right) / 2 * SIZE[0])]
    np.testing.assert_allclose(middle, np.array([0.3, 0.2, 0.1]) * 255, atol=2)  # b, g, r


def test_points_on_a_moving_car_go_and_the_others_are_kept_as_they_are(
    folder, stages, tmp_path, monkeypatch
):
    boxes = drive(oncoming)
    flat = {i.name: i.image_id for i in read_images_bin(stages[0] / "sparse" / "images.bin")}
    views = [m for m in range(MOMENTS // 2) if boxes[f"front/{2 * m:06d}.jpg"]][-4:]
    tracks = [(flat[f"front/{m:06d}.jpg"], 0) for m in views]
    left, top, right, bottom = boxes[f"front/{2 * views[0]:06d}.jpg"][0]
    # Straight ahead of that picture's camera, through the middle of the car it shows.
    turn, shift = pose("front", 2 * views[0])
    fx, fy, cx, cy = LENS
    ray = np.array(
        [((left + right) / 2 * SIZE[0] - cx) / fx, ((top + bottom) / 2 * SIZE[1] - cy) / fy, 1]
    )
    on_car = turn.T @ (ray * 8 - shift) * UNIT
    road = [((0.5, HEIGHT, 0.3 * n), [tracks[0]]) for n in range(250)]
    sparse = folder / "sparse" / "0"
    write_points(sparse, road)
    expected = (sparse / "points3D.bin").read_bytes()
    write_points(sparse, [*road, (on_car, tracks[:1])])

    _, trained = taken_out(folder, stages, tmp_path, monkeypatch, boxes)
    assert (sparse / "points3D.bin").read_bytes() == expected
    assert trained["points"] == expected


@pytest.mark.parametrize("why", ["no moving car", "too many pictures"])
def test_the_pictures_stay_as_they_are(folder, stages, tmp_path, monkeypatch, why):
    before = {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()}
    if why == "too many pictures":
        everywhere = {name: [(0, 0, 1, 1)] for name in NAMES[: len(NAMES) // 2 + 1]}
        monkeypatch.setattr(traffic, "covered", lambda *_: everywhere)
    changed, trained = taken_out(folder, stages, tmp_path, monkeypatch, drive(parked))
    assert (changed, trained) == (0, {})
    assert {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()} == before


@pytest.mark.parametrize("render", [np.nan, np.inf])
def test_a_first_scene_that_went_wrong_ends_the_build(
    folder, stages, tmp_path, monkeypatch, render
):
    with pytest.raises(RuntimeError, match="no usable picture"):
        taken_out(folder, stages, tmp_path, monkeypatch, drive(oncoming), render)


def test_it_can_be_cancelled_while_looking(folder, stages, tmp_path):
    with pytest.raises(inventory.InspectionCancelled):
        traffic.remove(None, folder, *stages, tmp_path / "first", CONFIG, None, cancel=lambda: True)


# ---- the detector ----


@pytest.mark.parametrize("content", [None, b"", b"another file"])
def test_only_the_known_weights_are_loaded(tmp_path, caplog, content):
    if content is not None:
        (tmp_path / traffic.WEIGHTS).write_bytes(content)
    assert traffic.blocker(tmp_path) == (traffic.MISSING if content is None else traffic.WRONG)
    assert caplog.text == ""  # a page asks this again and again
    assert traffic.load(tmp_path) is None
    assert ("not the expected file" in caplog.text) == (content is not None)


def test_the_known_weights_block_nothing(tmp_path, monkeypatch):
    (tmp_path / traffic.WEIGHTS).write_bytes(b"weights")
    monkeypatch.setattr(traffic, "WEIGHTS_SHA256", hashlib.sha256(b"weights").hexdigest())
    assert traffic.blocker(tmp_path) is None


def test_the_detectors_answer_is_read_as_boxes_of_vehicles():
    """A 640 x 320 picture. Cell 81 of the first grid is its second row and second column."""
    out = np.zeros((1, 8400, 85), np.float32)
    given = []

    def say(cell, kind, score, centre, size):
        out[0, cell, :2], out[0, cell, 2:4] = centre, np.log(size)
        out[0, cell, 4], out[0, cell, 5 + kind] = 1, score

    say(81, 2, 0.9, (9, 4), (20, 10))  # a car: centre (10, 5) x 8 px, 160 x 80 px
    say(82, 7, 0.8, (8, 4), (20, 10))  # the same one again, as a lorry
    say(500, 0, 0.9, (3, 3), (5, 5))  # a person
    say(900, 2, 0.3, (3, 3), (5, 5))  # too unsure
    net = SimpleNamespace(setInput=given.append, forward=lambda: out)
    picture = np.zeros((320, 640, 3), np.uint8)
    picture[..., 0] = 200  # blue

    (box,) = traffic.detect(net, picture)
    np.testing.assert_allclose(box, (0, 0, 160 / 640, 80 / 320), atol=1e-6)
    (blob,) = given
    assert blob.shape == (1, 3, 640, 640)
    assert blob[0, :, 100, 100].tolist() == [0, 0, 200]  # r, g, b as they are
    assert blob[0, :, 400, 100].tolist() == [114, 114, 114]  # below the picture
