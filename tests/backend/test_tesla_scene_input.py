"""Pictures and a model for the trainer. Made-up drive, made-up pictures. No recording."""

import json

import cv2
import numpy as np
import pytest

from backend.services.colmap_io import camera_center, qvec_to_rotmat, read_model
from backend.services.tesla import inventory, scene_input, visual_rig
from backend.services.tesla.inventory import ROLES

RATE = scene_input.PICTURE_RATE_HZ
SIZE = 480, 300
LENS = 260.0, 260.0, 240.0, 150.0
YAW = {"front": 0, "left_pillar": -70, "right_pillar": 70}
SPOT = {
    "front": (0.0, 0.0, 0.0),
    "left_pillar": (-0.8, 0.0, -1.5),
    "right_pillar": (0.8, 0.0, -1.5),
}
TINT = {"front": 1.0, "left_pillar": 0.9, "right_pillar": 1.1}
SKY = np.array([190.0, 170.0, 150.0])


def turned(degrees):
    h = np.radians(degrees)
    return np.array([[np.cos(h), 0, -np.sin(h)], [0, 1, 0], [np.sin(h), 0, np.cos(h)]])


def car_at(seconds):
    """A curve with a bump a straight line between solved moments would miss."""
    turn = turned(4 * seconds + 0.6 * np.sin(9 * seconds))
    centre = np.array([0.4 * seconds**2, 0.03 * np.sin(11 * seconds), 6 * seconds])
    return turn, -turn @ centre


def camera_at(role, seconds):
    turn, shift = car_at(seconds)
    on = turned(YAW[role])
    return on @ turn, on @ (shift - np.array(SPOT[role]))


@pytest.fixture(scope="module")
def world():
    """Coloured balls along the drive: (positions, colours)."""
    rng = np.random.default_rng(3)
    points = np.stack(
        [rng.uniform(-14, 18, 1500), rng.uniform(-1.5, 3, 1500), rng.uniform(-8, 40, 1500)], axis=1
    )
    away = np.array([np.hypot(x - 0.4 * (z / 6) ** 2, 0) for x, _, z in points]) > 3
    return points[away], rng.uniform(40, 200, (away.sum(), 3))


def draw(world, role, seconds):
    """The picture and, by point, where its ball is seen."""
    points, colours = world
    rotation, translation = camera_at(role, seconds)
    at = points @ rotation.T + translation
    picture = np.full((SIZE[1], SIZE[0], 3), 90.0)
    picture[:140] = SKY
    fx, fy, cx, cy = LENS
    seen = {}
    for index in np.argsort(-at[:, 2]):
        x, y, z = at[index]
        if not 2 < z < 25:
            continue
        u, v = fx * x / z + cx - 0.5, fy * y / z + cy - 0.5
        if not (5 < u < SIZE[0] - 5 and 5 < v < SIZE[1] - 5):
            continue
        radius = max(3, int(60 / z))
        centre = round(u * 16), round(v * 16)
        cv2.circle(picture, centre, radius * 16, colours[index].tolist(), -1, cv2.LINE_AA, 4)
        seen[int(index)] = u + 0.5, v + 0.5
    picture = np.clip(picture * TINT[role], 0, 255).astype(np.uint8)
    return picture, seen


@pytest.fixture
def solved(tmp_path, world):
    """Folders as ``stage``, ``solve`` and ``undistort`` leave them, with a straight lens."""
    roles = list(YAW)
    stage, model, flat, dense = (tmp_path / n for n in ("stage", "model", "flat", "dense"))
    mask = np.full((SIZE[1], SIZE[0]), 255, np.uint8)
    mask[270:] = 0  # the bonnet
    mask[:, :40] = 0  # and a mirror on the left
    rows, tracks = [], {}

    def moments(folder, rate, count):
        found = [
            {"sync_id": f"{n:06d}", "drive_us": round(1e6 * n / rate), "travelled_m": 6 * n / rate}
            for n in range(count)
        ]
        folder.mkdir()
        (folder / "source.json").write_text(json.dumps({"roles": roles, "moments": found}))
        return found

    for role in roles:
        (flat / "images" / role).mkdir(parents=True)
        (flat / "masks" / role).mkdir(parents=True)
    for moment in moments(stage, visual_rig.RATE_HZ, 12):
        for number, role in enumerate(roles, 1):
            seconds, name = moment["drive_us"] / 1e6, f"{role}/{moment['sync_id']}.jpg"
            picture, seen = draw(world, role, seconds)
            cv2.imwrite(str(flat / "images" / name), picture, [cv2.IMWRITE_JPEG_QUALITY, 98])
            cv2.imwrite(str(flat / "masks" / f"{name}.png"), mask)
            rotation, translation = camera_at(role, seconds)
            image = len(rows) // 2 + 1
            pose = *visual_rig._quaternion(rotation), *translation
            rows.append(f"{image} {' '.join(map(str, pose))} {number} {name}")
            rows.append(" ".join(f"{u} {v} {p + 1}" for p, (u, v) in seen.items()))
            for index, point in enumerate(seen):
                tracks.setdefault(point, []).append(f"{image} {index}")
    more = moments(dense, RATE, 23)
    for role in roles:
        (dense / "rig" / role).mkdir(parents=True)
        for moment in more:
            picture, _ = draw(world, role, moment["drive_us"] / 1e6)
            cv2.imwrite(str(dense / "rig" / role / f"{moment['sync_id']}.jpg"), picture)
    lens = " ".join(map(str, LENS))
    kinds = {model: ("OPENCV", f"{lens} 0 0 0 0"), flat / "sparse": ("PINHOLE", lens)}
    for folder, (kind, values) in kinds.items():
        folder.mkdir()
        cameras = [f"{n} {kind} {SIZE[0]} {SIZE[1]} {values}" for n in range(1, len(roles) + 1)]
        (folder / "cameras.txt").write_text("\n".join(cameras) + "\n")
        (folder / "images.txt").write_text("\n".join(rows) + "\n")
        points = [
            f"{p + 1} {' '.join(map(str, world[0][p]))} 9 9 9 0.5 {' '.join(track)}"
            for p, track in tracks.items()
        ]
        (folder / "points3D.txt").write_text("\n".join(points) + "\n")
    (flat / "sparse" / "points3D.bin").write_bytes(b"\0" * 8)
    return stage, model, flat, dense


def test_pictures_between_the_solved_moments_are_placed_where_the_car_was(solved, tmp_path):
    found = scene_input.prepare(*solved, tmp_path / "out")

    assert (found.pictures, found.added_moments, found.skipped_moments) == (69, 11, 0)
    model = read_model(found.folder / "sparse" / "0")
    assert len(model.images) == 69
    for image in model.images:
        role, name = image.name.split("/")
        rotation, translation = camera_at(role, int(name[:6]) / RATE)
        off = qvec_to_rotmat(image.qvec) @ rotation.T
        assert np.degrees(np.arccos(np.clip((np.trace(off) - 1) / 2, -1, 1))) < 0.1
        assert camera_center(image) == pytest.approx(-rotation.T @ translation, abs=0.02)


def test_the_model_still_fits_the_cropped_and_halved_pictures(solved, tmp_path, world):
    found = scene_input.prepare(*solved, tmp_path / "out")

    model = read_model(found.folder / "sparse" / "0")
    image = next(i for i in model.images if i.name == "front/000008.jpg")
    camera = model.cameras[image.camera_id]
    picture = cv2.imread(str(found.folder / "images" / image.name))
    assert picture.shape[:2] == (camera.height, camera.width)
    assert (camera.width, camera.height) == (208, 128)  # the car is gone
    sharp, seen = draw(world, "front", 1.0)
    # Where the cropped picture sits in the whole one, by its looks alone.
    small = cv2.resize(sharp, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA)
    match = cv2.minMaxLoc(cv2.matchTemplate(small, picture, cv2.TM_CCOEFF_NORMED))
    assert match[1] > 0.98
    left, top = 2 * np.array(match[3])
    fx, fy, cx, cy = camera.params
    points = {p: at for p, at in seen.items() if 160 < at[1] < 250}
    off = []
    for point, (u, v) in points.items():
        x, y, z = qvec_to_rotmat(image.qvec) @ world[0][point] + image.tvec
        off.append((2 * (fx * x / z + cx) + left - u, 2 * (fy * y / z + cy) + top - v))
    assert len(off) > 20 and np.abs(off).max() < 1.1


@pytest.mark.parametrize("wrong", ["blank", "bent"])
def test_a_picture_that_does_not_fit_its_place_is_left_out(solved, tmp_path, wrong):
    x, y = np.meshgrid(np.arange(SIZE[0], dtype=np.float32), np.arange(SIZE[1], dtype=np.float32))
    for role in YAW:
        path = str(solved[3] / "rig" / role / "000005.jpg")
        waves = cv2.remap(cv2.imread(path), x, y + 8 * np.sin(x / 25), cv2.INTER_LINEAR)
        cv2.imwrite(path, waves if wrong == "bent" else np.full_like(waves, 120))

    found = scene_input.prepare(*solved, tmp_path / "out")

    assert (found.added_moments, found.skipped_moments) == (10, 1)
    assert not list(found.folder.rglob("000005.jpg"))


def test_no_picture_is_added_across_a_gap_in_the_solve(solved, tmp_path):
    source = json.loads((solved[0] / "source.json").read_text())
    del source["moments"][5:7]
    (solved[0] / "source.json").write_text(json.dumps(source))

    found = scene_input.prepare(*solved, tmp_path / "out")

    names = {p.stem for p in (found.folder / "images" / "front").iterdir()}
    assert {"000008", "000014"} <= names
    assert not names & {"000009", "000010", "000011", "000012", "000013"}


def test_the_cameras_colours_are_brought_together(solved):
    flat = visual_rig.read_text_model(solved[2] / "sparse")

    found = scene_input.gains(flat, solved[2] / "images", list(YAW))

    for role in ("left_pillar", "right_pillar"):
        assert found[role] / found["front"] == pytest.approx(np.ones(3) / TINT[role], abs=0.03)


def test_cameras_that_share_too_little_keep_their_colours(solved):
    flat = visual_rig.read_text_model(solved[2] / "sparse")
    del flat.tracks[20:]

    found = scene_input.gains(flat, solved[2] / "images", list(YAW))

    assert all((value == 1).all() for value in found.values())


def test_the_sky_is_filled_and_a_white_wall_is_not():
    rng = np.random.default_rng(0)
    picture = np.full((300, 480, 3), 80.0) + rng.normal(0, 20, (300, 480, 3))
    picture[:150] = SKY
    picture[20:60, 300:400] = 250, 235, 220  # a bright cloud
    picture[:90, 260:440] = cv2.GaussianBlur(picture[:90, 260:440], (0, 0), 8)
    picture[:200, 100:200] = 205  # a white wall against the sky
    picture = np.clip(picture, 0, 255).astype(np.uint8)

    colour = scene_input.sky_colour([picture])
    share = scene_input.sky(picture, colour)

    assert colour == pytest.approx(SKY, abs=1)
    assert share[10:90, 20:90].min() > 0.95 and share[30:50, 320:380].min() > 0.95
    assert share[10:190, 110:190].max() < 0.05 and share[170:, 220:].max() < 0.05


@pytest.mark.parametrize("top", [(20, 18, 15), None])
def test_a_night_sky_and_a_roof_of_leaves_are_left_alone(top):
    noise = np.random.default_rng(0).uniform(0, 200, (300, 480, 3)).astype(np.uint8)
    if top:
        noise[:150] = top

    assert scene_input.sky_colour([noise] * 4) is None


def test_the_pictures_have_a_size_the_mac_trainer_can_use_as_it_is(solved, tmp_path):
    # Taking out moving cars puts renders of the trainer back into these pictures, so the
    # trainer must not crop them itself.
    scene_input.prepare(*solved, tmp_path / "input")

    sizes = {cv2.imread(str(p)).shape[:2] for p in (tmp_path / "input").rglob("*.jpg")}
    assert sizes and all(side % 16 == 0 for size in sizes for side in size)


def test_the_car_is_cropped_away_and_a_hopeless_mask_is_refused():
    mask = np.full((1000, 1600), 255, np.uint8)
    mask[800:, 300:1300] = 0
    mask[:, :100] = 0

    left, top, right, bottom = scene_input.crop(mask)

    assert (mask[top:bottom, left:right] == 0).mean() <= scene_input.MAX_CAR_SHARE
    assert left <= 128 and top == 0 and 1568 < right <= 1600 and 760 <= bottom <= 820
    with pytest.raises(visual_rig.RigRefused, match="fills too much"):
        scene_input.crop(np.zeros_like(mask))


def test_a_cancelled_run_leaves_nothing_and_another_attempt_is_not_overwritten(solved, tmp_path):
    calls = iter(range(10**6))
    with pytest.raises(inventory.InspectionCancelled):
        scene_input.prepare(*solved, tmp_path / "out", cancel=lambda: next(calls) > 30)
    assert {p.name for p in tmp_path.iterdir()} == {"stage", "model", "flat", "dense"}

    (tmp_path / "out").mkdir()
    with pytest.raises(visual_rig.RigRefused, match="another attempt"):
        scene_input.prepare(*solved, tmp_path / "out")


def test_the_picture_rate_fits_the_longest_window_a_stage_allows():
    assert set(YAW) <= set(ROLES)
    assert visual_rig.MAX_MOMENTS / RATE >= 30
