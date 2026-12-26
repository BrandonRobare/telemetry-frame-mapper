"""Turn a solved window into pictures and a model that a splat trainer can use.

The trainers take no masks, so the car itself is cropped away. The cameras' colours are matched,
the sky gets one flat colour, and pictures between the solved moments are added: their positions
are interpolated, then fitted to the points the solve already knows. Without them the road, which
only a few pictures see up close, stays full of holes.
"""

from __future__ import annotations

import json
import os
import shutil
import struct
import tempfile
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

from backend.services.tesla import inventory
from backend.services.tesla.inventory import Cancel
from backend.services.tesla.visual_rig import (
    MAX_MEDIAN_ERROR_PX,
    RATE_HZ,
    THREADS,
    Model,
    _lens,
    _lines,
    _quaternion,
    _refuse,
    read_text_model,
)

PICTURE_RATE_HZ = 2 * RATE_HZ
SCALE = 0.5  # of the undistorted pictures
TILE = 16  # the Mac trainer crops a picture whose sides are not a multiple of this
JPEG_QUALITY = 97

MAX_CAR_SHARE = 0.005  # of a cropped picture that may still show the car
MIN_KEPT_SHARE = 0.5  # of a picture; a mask that needs a deeper cut than this is wrong

MAX_GAIN = 1.25  # a larger difference is not the cameras' doing
MIN_GAIN_POINTS = 200
MAX_GAIN_POINTS = 4000

MIN_SKY_BRIGHTNESS = 60.0  # grey level; a night sky is left as it is
MAX_SKY_TEXTURE = 7.0  # standard deviation of the grey level around a pixel
MAX_SKY_DARKER = 60.0  # grey levels below the usual sky; clouds may be any brighter
SKY_TINT_OFF = (-18.0, 60.0)  # blue and green against red, from the usual: walls are less blue

MAX_GAP_S = 0.6  # between solved moments, to put a picture between them
MIN_POINTS = 100
MAX_FLOW_PX = 25.0  # from where the interpolated position puts a point
MAX_FLOW_BACK_PX = 0.7

Pose = tuple[np.ndarray, np.ndarray]  # rotation and translation, camera from world


@dataclass(frozen=True)
class SceneInput:
    """``folder`` holds ``images`` and ``sparse/0``. ``background`` is the sky's r, g, b in 0-1."""

    folder: Path
    pictures: int
    added_moments: int
    skipped_moments: int
    background: tuple[float, float, float] | None


# --- pictures ----------------------------------------------------------------------------------


def crop(mask: np.ndarray) -> tuple[int, int, int, int]:
    """(left, top, right, bottom) of what is left once the car, black in ``mask``, is cut off."""
    car = mask == 0
    height, width = car.shape
    left, top, right, bottom = 0, 0, width, height
    dx, dy = max(1, width // 100), max(1, height // 100)
    while car[top:bottom, left:right].mean() > MAX_CAR_SHARE:
        if (right - left) * (bottom - top) < MIN_KEPT_SHARE * width * height:
            raise _refuse("car_in_view", "The car fills too much of a camera's picture.")
        inside = car[top:bottom, left:right]
        strips = inside[:, :dx], inside[:dy], inside[:, -dx:], inside[-dy:]
        side = int(np.argmax([s.mean() for s in strips]))
        left, top = left + dx * (side == 0), top + dy * (side == 1)
        right, bottom = right - dx * (side == 2), bottom - dy * (side == 3)
    step = round(TILE / SCALE)
    return left, top, right - (right - left) % step, bottom - (bottom - top) % step


def gains(model: Model, images: Path, roles: Sequence[str]) -> dict[str, np.ndarray]:
    """What to multiply each camera's b, g, r by, from the points that several cameras see."""
    pictures: dict[str, np.ndarray] = {}

    def colour(point: int, name: str) -> np.ndarray | None:
        if name not in pictures:
            pictures[name] = cv2.GaussianBlur(cv2.imread(str(images / name)), (0, 0), 2)
        rotation, translation, camera = model.images[name]
        x, y, z = rotation @ model.points[point] + translation
        fx, fy, cx, cy = model.cameras[camera][3]
        picture = pictures[name]
        u, v = int(fx * x / z + cx), int(fy * y / z + cy)
        inside = z > 0 and 0 <= u < picture.shape[1] and 0 <= v < picture.shape[0]
        return np.log(np.clip(picture[v, u].astype(float), 8, 250)) if inside else None

    rows, differences = [], []
    order = np.random.default_rng(0).permutation(len(model.tracks))
    for point in order:
        by_role = {name.split("/")[0]: name for name in model.tracks[point]}
        if len(by_role) < 2:
            continue
        seen = [(role, colour(point, name)) for role, name in sorted(by_role.items())]
        seen = [(role, value) for role, value in seen if value is not None]
        for (a, first), (b, second) in zip(seen, seen[1:], strict=False):
            row = np.zeros(len(roles))
            row[roles.index(a)], row[roles.index(b)] = 1, -1
            rows.append(row)
            differences.append(second - first)
        if len(rows) >= MAX_GAIN_POINTS:
            break
    if len(rows) < MIN_GAIN_POINTS:
        return {role: np.ones(3) for role in roles}
    a, b = np.array(rows), np.array(differences)
    usual = np.abs(b - np.median(b, axis=0)).max(axis=1) < 0.7  # not the same spot, or a shine
    # The last row keeps the overall brightness. A camera that shares no point stays at 1.
    a, b = np.vstack([a[usual], np.ones(len(roles))]), np.vstack([b[usual], np.zeros(3)])
    found = np.exp(np.linalg.lstsq(a, b, rcond=None)[0]).clip(1 / MAX_GAIN, MAX_GAIN)
    return dict(zip(roles, found, strict=True))


def _flat(picture: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The grey level, and where it hardly changes."""
    grey = picture.astype(np.float32).mean(axis=2)
    mean = cv2.blur(grey, (9, 9))
    spread = np.sqrt(np.maximum(cv2.blur(grey * grey, (9, 9)) - mean * mean, 0))
    return grey, spread < MAX_SKY_TEXTURE


def sky_colour(pictures: Sequence[np.ndarray]) -> np.ndarray | None:
    """The usual b, g, r along the top of the pictures, or None where that is no bright sky."""
    found = []
    for picture in pictures:
        top = picture[: max(9, len(picture) // 20)]
        grey, flat = _flat(top)
        usable = flat & (grey > MIN_SKY_BRIGHTNESS)
        if usable.mean() > 0.3:
            found.append(np.median(top[usable], axis=0))
    return np.median(found, axis=0) if 4 * len(found) >= max(1, len(pictures)) else None


def sky(picture: np.ndarray, colour: np.ndarray) -> np.ndarray:
    """How much of each pixel is sky, 0 to 1: flat, of the sky's tint, and joined to the top."""
    grey, flat = _flat(picture)
    b, g, r = (picture[..., i].astype(np.float32) for i in range(3))
    near = grey > colour.mean() - MAX_SKY_DARKER
    for tint in ((b - r) - (colour[0] - colour[2]), (g - r) - (colour[1] - colour[2])):
        near &= (tint > SKY_TINT_OFF[0]) & (tint < SKY_TINT_OFF[1])
    _, labels = cv2.connectedComponents((near & flat).astype(np.uint8), connectivity=4)
    joined = np.unique(labels[:3])
    found = np.isin(labels, joined[joined > 0]).astype(np.uint8)
    # The edges are not flat, so grow back towards them.
    grown = cv2.dilate(found, np.ones((5, 5), np.uint8)) & near.astype(np.uint8)
    return cv2.GaussianBlur(grown.astype(np.float32), (0, 0), 1.5)


# --- positions between the solved moments --------------------------------------------------------


def between(times: np.ndarray, values: np.ndarray, at: float) -> np.ndarray:
    """A cubic through the four nearest of ``values``, at ``at``."""
    first = int(np.clip(np.searchsorted(times, at) - 2, 0, len(times) - 4))
    near = times[first : first + 4]
    weights = [
        np.prod([(at - near[k]) / (near[j] - near[k]) for k in range(4) if k != j])
        for j in range(4)
    ]
    return np.tensordot(weights, values[first : first + 4], axes=1)


def _nearest_rotation(m: np.ndarray) -> np.ndarray:
    u, _, v = np.linalg.svd(m)
    return u @ np.diag([1, 1, np.linalg.det(u @ v)]) @ v


def _projected(points: np.ndarray, pose: Pose, seen_by: Pose, lens: np.ndarray):
    """Pixels and depth of world points in a camera placed on the car by ``seen_by``."""
    at = (points @ pose[0].T + pose[1]) @ seen_by[0].T + seen_by[1]
    depth = np.maximum(at[:, 2], 1e-3)
    fx, fy, cx, cy = lens
    return np.stack([fx * at[:, 0] / depth + cx, fy * at[:, 1] / depth + cy], axis=1), at[:, 2]


def fit(pose: Pose, seen: Sequence[tuple[np.ndarray, np.ndarray, Pose, np.ndarray]]):
    """The car's pose that puts known points where they are seen, and the median error in pixels.

    ``seen`` lists, by camera, world points, their pixels, the camera's place on the car and lens.
    """

    def errors(pose: Pose) -> np.ndarray:
        return np.concatenate([_projected(p, pose, on, lens)[0] - at for p, at, on, lens in seen])

    def moved(pose: Pose, by: np.ndarray) -> Pose:
        turn = cv2.Rodrigues(by[:3])[0]
        return turn @ pose[0], turn @ pose[1] + by[3:]

    for _ in range(12):
        now = errors(pose)
        slopes = np.stack([(errors(moved(pose, d)) - now) / 1e-5 for d in np.eye(6) * 1e-5], axis=2)
        weight = 1 / (1 + (np.linalg.norm(now, axis=1) / 1.5) ** 2) ** 2
        a = np.einsum("nij,n,nik->jk", slopes, weight, slopes)
        step = -np.linalg.solve(a, np.einsum("nij,n,ni->j", slopes, weight, now))
        pose = moved(pose, step)
        if np.abs(step).max() < 1e-6:
            break
    return pose, float(np.median(np.linalg.norm(errors(pose), axis=1)))


def _followed(before: np.ndarray, after: np.ndarray, pixels: np.ndarray, guess: np.ndarray):
    """Where ``pixels`` went, and which of them came back when followed the other way."""
    options = {"winSize": (21, 21), "maxLevel": 2, "flags": cv2.OPTFLOW_USE_INITIAL_FLOW}
    pixels, guess = pixels.astype(np.float32), guess.astype(np.float32)
    there, ok, _ = cv2.calcOpticalFlowPyrLK(before, after, pixels, guess.copy(), **options)
    back, ok_back, _ = cv2.calcOpticalFlowPyrLK(after, before, there, pixels.copy(), **options)
    good = (ok[:, 0] > 0) & (ok_back[:, 0] > 0)
    good &= np.linalg.norm(back - pixels, axis=1) < MAX_FLOW_BACK_PX
    return there, good & (np.linalg.norm(there - guess, axis=1) < MAX_FLOW_PX)


# --- the whole step ------------------------------------------------------------------------------


def _observations(sparse: Path) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """By picture, the pixels (first pixel centred on 0) and the world points seen there."""
    points = {}
    for line in _lines(sparse / "points3D.txt"):
        parts = line.split()
        points[int(parts[0])] = np.array(parts[1:4], dtype=float)
    lines, out = _lines(sparse / "images.txt"), {}
    for head, body in zip(lines[::2], lines[1::2], strict=True):
        found = np.array(body.split(), dtype=float).reshape(-1, 3)
        found = found[found[:, 2] >= 0]
        world = np.array([points[int(i)] for i in found[:, 2]]).reshape(-1, 3)
        out[head.split()[9]] = found[:, :2] - 0.5, world
    return out


def _write_model(folder: Path, cameras: dict, images: dict[str, tuple[Pose, int]]) -> None:
    """``cameras.bin`` and ``images.bin`` of pinhole cameras; the points are copied elsewhere."""
    data = struct.pack("<Q", len(cameras))
    for number, (width, height, lens) in sorted(cameras.items()):
        data += struct.pack("<iiQQ4d", number, 1, width, height, *lens)
    (folder / "cameras.bin").write_bytes(data)
    data = struct.pack("<Q", len(images))
    for index, (name, ((rotation, translation), camera)) in enumerate(sorted(images.items()), 1):
        data += struct.pack("<i7di", index, *_quaternion(rotation), *translation, camera)
        data += name.encode() + b"\0" + struct.pack("<Q", 0)
    (folder / "images.bin").write_bytes(data)


class _Car:
    """A solved window: where the cameras sit on the car, and where the car was."""

    def __init__(self, solved_dir: Path, model_dir: Path, flat_dir: Path, dense_dir: Path):
        self.flat_dir, self.dense_dir = flat_dir, dense_dir
        bent, flat = read_text_model(model_dir), read_text_model(flat_dir / "sparse")
        self.flat = flat
        self.roles = sorted({name.split("/")[0] for name in flat.images})
        self.solved = [
            m
            for m in _source(solved_dir)
            if all(f"{role}/{m['sync_id']}.jpg" in flat.images for role in self.roles)
        ]
        if len(self.solved) < 4:
            raise _refuse("too_short", "Too few solved moments to build a scene from.")
        front = [flat.images[f"front/{m['sync_id']}.jpg"][:2] for m in self.solved]
        self.known = {m["drive_us"]: pose for m, pose in zip(self.solved, front, strict=True)}
        self.times = np.array(list(self.known)) / 1e6
        self.turns = np.array([turn for turn, _ in front])
        self.centres = np.array([-turn.T @ shift for turn, shift in front])
        self.seen = _observations(flat_dir / "sparse")

        # The solve holds the cameras still on the car, so one moment tells where each of them is.
        middle = self.solved[len(self.solved) // 2]["sync_id"]
        base = flat.images[f"front/{middle}.jpg"]
        self.on_car: dict[str, Pose] = {}
        self.camera, self.lens, self.maps, self.cut = {}, {}, {}, {}
        for role in self.roles:
            name = f"{role}/{middle}.jpg"
            rotation, translation, number = flat.images[name]
            turn = rotation @ base[0].T
            self.on_car[role] = turn, translation - turn @ base[1]
            _, width, height, (fx, fy, cx, cy) = flat.cameras[number]
            self.camera[role] = number
            self.lens[role] = np.array([fx, fy, cx - 0.5, cy - 0.5])
            self.maps[role] = cv2.initUndistortRectifyMap(
                *_lens(bent.cameras[bent.images[name][2]]),
                None,
                _lens(flat.cameras[number])[0],
                (width, height),
                cv2.CV_32FC1,
            )
            mask = cv2.imread(str(flat_dir / "masks" / f"{name}.png"), cv2.IMREAD_GRAYSCALE)
            self.cut[role] = crop(mask)

    def picture(self, role: str, moment: dict) -> np.ndarray:
        """A picture of the dense window, undistorted."""
        path = self.dense_dir / "rig" / role / f"{moment['sync_id']}.jpg"
        return cv2.remap(cv2.imread(str(path)), *self.maps[role], cv2.INTER_LINEAR)

    def place(self, moment: dict) -> Pose | None:
        """The car's pose at a moment of the dense window, or None when it is not sure."""
        if moment["drive_us"] in self.known:
            return self.known[moment["drive_us"]]
        at, times = moment["drive_us"] / 1e6, self.times
        after = int(np.searchsorted(times, at))
        if not 0 < after < len(times) or times[after] - times[after - 1] > MAX_GAP_S:
            return None
        turn = _nearest_rotation(between(times, self.turns, at))
        guess = turn, -turn @ between(times, self.centres, at)
        found = []
        for role in self.roles:
            now = cv2.cvtColor(self.picture(role, moment), cv2.COLOR_BGR2GRAY)
            for neighbour in self.solved[after - 1 : after + 1]:
                found += self._follow(role, neighbour, now, guess)
        if sum(len(points) for points, *_ in found) < MIN_POINTS:
            return None
        pose, error = fit(guess, found)
        return pose if error <= MAX_MEDIAN_ERROR_PX else None

    def _follow(self, role: str, neighbour: dict, now: np.ndarray, guess: Pose) -> list[tuple]:
        """The known points of a solved picture, where they are found in ``now``."""
        name = f"{role}/{neighbour['sync_id']}.jpg"
        pixels, world = self.seen[name]
        on_car, lens = self.on_car[role], self.lens[role]
        expected, depth = _projected(world, guess, on_car, lens)
        edge = np.array(now.shape[::-1]) - 10
        usable = (depth > 0) & (expected > 10).all(axis=1) & (expected < edge).all(axis=1)
        if not usable.any():
            return []
        before = cv2.imread(str(self.flat_dir / "images" / name), cv2.IMREAD_GRAYSCALE)
        there, good = _followed(before, now, pixels[usable], expected[usable])
        return [(world[usable][good], there[good], on_car, lens)]


def _source(stage_dir: Path) -> list[dict]:
    return json.loads((stage_dir / "source.json").read_text(encoding="utf-8"))["moments"]


def prepare(
    solved_dir: Path,
    model_dir: Path,
    flat_dir: Path,
    dense_dir: Path,
    out_dir: Path,
    *,
    cancel: Cancel = lambda: False,
    threads: int = THREADS,
) -> SceneInput:
    """Write the trainer's ``images`` and ``sparse/0`` into a new ``out_dir``.

    ``solved_dir`` is the staged window, ``model_dir`` its accepted model and ``flat_dir`` what
    ``undistort`` made of them. ``dense_dir`` is the same window staged at ``PICTURE_RATE_HZ``.
    A picture whose position cannot be confirmed is left out.
    """
    if out_dir.exists():
        raise _refuse("folder_exists", "The folder of another attempt is in the way.")
    car = _Car(solved_dir, model_dir, flat_dir, dense_dir)
    flat, roles = car.flat, car.roles
    dense = _source(dense_dir)
    out_dir.parent.mkdir(parents=True, exist_ok=True)
    building = Path(tempfile.mkdtemp(prefix=f".{out_dir.name}-", dir=out_dir.parent))
    try:
        with ThreadPoolExecutor(threads) as pool:

            def place(moment: dict) -> Pose | None:
                inventory._check(cancel)
                return car.place(moment)

            placed = list(pool.map(place, dense))
            use = [(m, pose) for m, pose in zip(dense, placed, strict=True) if pose is not None]
            factor = gains(flat, flat_dir / "images", roles)

            def cropped(role: str, moment: dict) -> np.ndarray:
                left, top, right, bottom = car.cut[role]
                whole = np.clip(car.picture(role, moment) * factor[role], 0, 255).astype(np.uint8)
                return whole[top:bottom, left:right]

            some = [(role, m) for m, _ in use[:: max(1, len(use) // 10)] for role in roles]
            colour = sky_colour(list(pool.map(lambda job: cropped(*job), some)))

            def write(job: tuple[str, dict]) -> None:
                inventory._check(cancel)
                role, moment = job
                out = cropped(role, moment)
                if colour is not None:
                    share = sky(out, colour)[..., None]
                    out = (out * (1 - share) + colour * share).astype(np.uint8)
                size = round(out.shape[1] * SCALE), round(out.shape[0] * SCALE)
                path = building / "images" / role / f"{moment['sync_id']}.jpg"
                path.parent.mkdir(parents=True, exist_ok=True)
                small = cv2.resize(out, size, interpolation=cv2.INTER_AREA)
                cv2.imwrite(str(path), small, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])

            list(pool.map(write, [(role, m) for m, _ in use for role in roles]))

        cameras, images = {}, {}
        for role in roles:
            left, top, right, bottom = car.cut[role]
            fx, fy, cx, cy = flat.cameras[car.camera[role]][3]
            width, height = round((right - left) * SCALE), round((bottom - top) * SCALE)
            sx, sy = width / (right - left), height / (bottom - top)
            moved = fx * sx, fy * sy, (cx - left) * sx, (cy - top) * sy
            cameras[car.camera[role]] = width, height, moved
            turn, shift = car.on_car[role]
            for moment, (rotation, translation) in use:
                pose = turn @ rotation, turn @ translation + shift
                images[f"{role}/{moment['sync_id']}.jpg"] = pose, car.camera[role]
        sparse = building / "sparse" / "0"
        sparse.mkdir(parents=True)
        _write_model(sparse, cameras, images)
        shutil.copyfile(flat_dir / "sparse" / "points3D.bin", sparse / "points3D.bin")
        inventory._check(cancel)
        os.rename(building, out_dir)
    finally:
        shutil.rmtree(building, ignore_errors=True)
    added = sum(m["drive_us"] not in car.known for m, _ in use)
    background = None if colour is None else tuple(float(c) / 255 for c in colour[::-1])
    return SceneInput(out_dir, len(images), added, len(dense) - len(use), background)
