"""Take cars that drive past out of a scene's pictures, so that no ghost of them is trained.

A small detector finds vehicles in the prepared pictures. Where each one stands on the road tells
the moving from the parked: the car's own path gives the road, and a parked car stays where it is
in every camera. What a moving car covers is replaced by a render of a first, short scene that was
trained without any picture showing one. Points of the solve that lie on moving cars go too.

The detector's weights are not part of the app and are never downloaded by it.
"""

from __future__ import annotations

import hashlib
import json
import logging
import shutil
import struct
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from backend.services.colmap_io import (
    qvec_to_rotmat,
    read_cameras_bin,
    read_images_bin,
    read_points3d_bin,
)
from backend.services.splat_backends import TrainerConfig
from backend.services.tesla import inventory
from backend.services.tesla.inventory import Cancel
from backend.services.tesla.scene_input import JPEG_QUALITY
from backend.services.tesla.visual_rig import TYPICAL

logger = logging.getLogger(__name__)

# YOLOX-s from OpenCV's model zoo, Apache-2.0:
# https://huggingface.co/opencv/object_detection_yolox
WEIGHTS = "object_detection_yolox_2022nov.onnx"
WEIGHTS_SHA256 = "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063"
INPUT_PX = 640
STRIDES = 8, 16, 32
VEHICLES = 2, 3, 5, 7  # COCO's car, motorcycle, bus and truck
MISSING = "The car detector is not installed. The user manual says how to add it."
WRONG = "The car detector is not the expected file. The user manual says which one to add."
MIN_CONFIDENCE = 0.35
MAX_OVERLAP = 0.5

CAMERA_HEIGHT_M = 1.1  # above the road, where the scene's own points do not tell
HEIGHTS_M = 0.7, 2.0  # that they may tell
MIN_ROAD_POINTS = 100
MAX_ACROSS_M = 12.0  # from the driven path; further off, a slope decides where a car seems to be
MAX_AWAY_M = 60.0
CUT_OFF = 0.985  # of the height: a box that reaches lower may not show where the car stands
SPAN_S = 1.0  # sightings this close in time are compared
SPEEDS = np.arange(3.0, 36.0)  # m/s, either way
SLOW = np.arange(-2.0, 3.0)
MIN_LEAD = 3  # moments that a speed explains and standing still does not
MAX_SPEED_CHANGE = 8.0
# In the drive this was tried on, passing cars were followed over 22 m or more, and the longest
# chain of mistakes was 6 m. Other choices of the limits above gave much the same. These metres
# are about an eighth short: the usual spacing of the cameras is less than this car's.
MIN_TRAVEL_M = 14.0
MIN_MOMENTS = 8

GAP_S = 0.5  # a car may go unseen for this long before its track ends
NEAR_M = 12.0  # a car this close is covered even where the detector missed it
MIN_SHARE = 0.2  # of what the car should cover, for a box to be taken for it
LENGTH_M, HALF_WIDTH_M, HEIGHT_M = 5.0, 1.2, 2.1
BESIDE_M = 3.0  # along the road; nearer than this, a camera sees a car's side
PAD, PAD_BELOW = 0.08, 0.15  # of the box; the shadow is below

FIRST_ITERATIONS = 5_000  # enough to look like the street; the final scene is trained in full
SOFT_EDGE_PX = 2.0

Box = tuple[float, float, float, float]  # left, top, right, bottom, as shares of the picture
Pose = tuple[np.ndarray, np.ndarray]


# --- finding vehicles --------------------------------------------------------------------------


def _weights(folder: Path) -> tuple[bytes, str | None]:
    """(the weights, why they cannot be used)."""
    try:
        data = (folder / WEIGHTS).read_bytes()
    except OSError:
        return b"", MISSING
    known = hashlib.sha256(data).hexdigest() == WEIGHTS_SHA256
    return data, None if known else WRONG


def blocker(folder: Path) -> str | None:
    """Why moving cars cannot be taken out, or None."""
    return _weights(folder)[1]


def load(folder: Path):
    """The detector, or None if its weights are not in ``folder`` or are not the known ones."""
    data, problem = _weights(folder)
    if problem == WRONG:
        logger.warning("%s is not the expected file; moving cars stay in the scene", WEIGHTS)
    return None if problem else cv2.dnn.readNetFromONNX(np.frombuffer(data, np.uint8))


def _cells() -> tuple[np.ndarray, np.ndarray]:
    places, sizes = [], []
    for stride in STRIDES:
        n = INPUT_PX // stride
        y, x = np.mgrid[:n, :n]
        places.append(np.stack([x.ravel(), y.ravel()], axis=1))
        sizes.append(np.full((n * n, 1), stride))
    return np.concatenate(places), np.concatenate(sizes)


def detect(net, picture: np.ndarray) -> list[Box]:
    """The vehicles in a b, g, r picture."""
    height, width = picture.shape[:2]
    scale = INPUT_PX / max(height, width)
    size = round(width * scale), round(height * scale)
    padded = np.full((INPUT_PX, INPUT_PX, 3), 114, np.float32)
    padded[: size[1], : size[0]] = cv2.resize(cv2.cvtColor(picture, cv2.COLOR_BGR2RGB), size)
    net.setInput(padded.transpose(2, 0, 1)[None])
    out = net.forward().reshape(-1, 85)
    places, strides = _cells()
    centres = (out[:, :2] + places) * strides / scale
    sizes = np.exp(out[:, 2:4]) * strides / scale
    scores = out[:, 4] * out[:, [5 + kind for kind in VEHICLES]].max(axis=1)
    boxes = np.concatenate([centres - sizes / 2, sizes], axis=1)
    kept = cv2.dnn.NMSBoxes(boxes.tolist(), scores.tolist(), MIN_CONFIDENCE, MAX_OVERLAP)
    found = []
    for x, y, w, h in boxes[np.array(kept, dtype=int).ravel()]:
        edges = np.clip([x / width, y / height, (x + w) / width, (y + h) / height], 0, 1)
        found.append(tuple(map(float, edges)))
    return found


# --- where they are on the road ------------------------------------------------------------------


@dataclass(frozen=True)
class Sighting:
    name: str
    time: float  # seconds
    along: float  # metres along the driven path
    across: float  # metres to its right
    away: float  # metres from the camera
    box: Box


@dataclass(frozen=True)
class Track:
    """A moving car: where it was, by time."""

    sightings: tuple[Sighting, ...]

    def at(self, time: float) -> tuple[float, float]:
        times = np.array([s.time for s in self.sightings])
        found = []
        for values in ([s.along for s in self.sightings], [s.across for s in self.sightings]):
            values = np.array(values)
            # The nearest sightings, and never so few that one of them decides.
            near = np.argsort(np.abs(times - time), kind="stable")[:6]
            spread = np.ptp(times[near]) > 0
            line = np.polyfit(times[near] - time, values[near], 1 if spread else 0)
            found.append(float(line[-1]))
        return found[0], found[1]


def _slack(away):
    return 1.2 + 0.035 * away


class Road:
    """The prepared pictures' places, and the road under the driven path, in metres.

    The scale is the known distance between the front and the rear camera, so it needs no speed.
    """

    def __init__(self, folder: Path):
        sparse = folder / "sparse" / "0"
        images = {image.name: image for image in read_images_bin(sparse / "images.bin")}
        cameras = read_cameras_bin(sparse / "cameras.bin")
        moments = sorted(name.split("/")[1] for name in images if name.startswith("front/"))
        self.poses: dict[str, Pose] = {}
        self.lens: dict[str, tuple] = {}
        for name, image in images.items():
            camera = cameras[image.camera_id]
            self.poses[name] = qvec_to_rotmat(image.qvec), np.asarray(image.tvec)
            self.lens[name] = camera.width, camera.height, np.array(camera.params)
        centres = {name: -turn.T @ shift for name, (turn, shift) in self.poses.items()}
        apart = [np.linalg.norm(centres[f"front/{m}"] - centres[f"back/{m}"]) for m in moments]
        self.metres = float(np.linalg.norm(TYPICAL["back"][2]) / np.median(apart))
        self.centres = {name: centre * self.metres for name, centre in centres.items()}
        front = np.array([self.centres[f"front/{m}"] for m in moments])
        step = np.linalg.norm(np.diff(front, axis=0), axis=1)
        moving = np.r_[True, step > 0.02]  # standing still has no direction
        front, self.along = front[moving], np.r_[0.0, np.cumsum(step)][moving]
        up = -np.array([self.poses[f"front/{m}"][0][1] for m in moments])[moving]
        ahead = np.gradient(front, axis=0)
        self.ahead = ahead / np.linalg.norm(ahead, axis=1)[:, None]
        up -= (up * self.ahead).sum(axis=1)[:, None] * self.ahead
        self.up = up / np.linalg.norm(up, axis=1)[:, None]
        self.right = np.cross(self.ahead, self.up)
        points = read_points3d_bin(sparse / "points3D.bin")[0].astype(float) * self.metres
        self.road = front - self._height(front, points) * self.up

    def _height(self, front: np.ndarray, points: np.ndarray) -> float:
        """Of the front camera above the road the car drove over."""
        below = []
        for i in range(len(front)):
            at = points - front[i]
            here = (np.abs(at @ self.ahead[i]) < 1.5) & (np.abs(at @ self.right[i]) < 2)
            below.append(-at[here] @ self.up[i])
        found = np.concatenate(below)
        found = found[(found > HEIGHTS_M[0]) & (found < HEIGHTS_M[1])]
        return float(np.median(found)) if len(found) >= MIN_ROAD_POINTS else CAMERA_HEIGHT_M

    def stands(self, name: str, box: Box) -> tuple[float, float, float] | None:
        """(along, across, away) of the middle of the vehicle in ``box``, on the road."""
        width, height, (fx, fy, cx, cy) = self.lens[name]
        u, v = (box[0] + box[2]) / 2 * width, box[3] * height
        ray = self.poses[name][0].T @ np.array([(u - cx) / fx, (v - cy) / fy, 1.0])
        ray, start = ray / np.linalg.norm(ray), self.centres[name]
        down = self.up @ ray
        # The road is flat near each spot of the path; the right spot is the one it lands beside.
        far = ((self.road - start) * self.up).sum(axis=1) / np.where(down < -0.005, down, np.nan)
        spots = start + far[:, None] * ray - self.road
        beside = np.where(far > 0, np.abs((spots * self.ahead).sum(axis=1)), np.nan)
        if np.isnan(beside).all():
            return None
        i = int(np.nanargmin(beside))
        along, across = self.along[i] + spots[i] @ self.ahead[i], spots[i] @ self.right[i]
        # The box ends at the bumper that faces the camera: the rear of a parked car ahead, its
        # front once passed. Its middle does not move.
        own = (start - self.road[i]) @ self.ahead[i] + self.along[i]
        along += np.clip((along - own) / BESIDE_M, -1, 1) * LENGTH_M / 2
        return float(along), float(across), float(far[i])

    def shows(self, name: str, along: float, across: float) -> tuple[Box, float] | None:
        """(what a car standing there covers, how far it is), or None if it is out of view."""
        i = int(np.argmin(np.abs(self.along - along)))
        lengths = along - self.along[i] + np.linspace(-0.5, 0.5, 11) * LENGTH_M
        widths = across + np.linspace(-1, 1, 5) * HALF_WIDTH_M
        x, y, z = (g.ravel() for g in np.meshgrid(lengths, widths, np.linspace(0, HEIGHT_M, 5)))
        body = self.road[i] + np.outer(x, self.ahead[i]) + np.outer(y, self.right[i])
        body += np.outer(z, self.up[i])
        turn, _ = self.poses[name]
        at = (body - self.centres[name]) @ turn.T
        at = at[at[:, 2] > 0.3]
        width, height, (fx, fy, cx, cy) = self.lens[name]
        u = (fx * at[:, 0] / at[:, 2] + cx) / width
        v = (fy * at[:, 1] / at[:, 2] + cy) / height
        if not ((u > 0) & (u < 1) & (v > 0) & (v < 1)).any():
            return None
        box = np.clip([u.min(), v.min(), u.max(), v.max()], 0, 1)
        away = float(np.linalg.norm(body - self.centres[name], axis=1).min())
        return tuple(map(float, box)), away


# --- which of them move -------------------------------------------------------------------------


def _speed(time, along, moment) -> float | None:
    """The speed that explains more of the sightings around one than standing still, if any.

    Arguments are relative to the sighting; ``along`` is (offset, slack). A moment counts once,
    however many cameras saw the car in it.
    """
    offset, slack = along
    moments = np.unique(moment)
    of = moment[:, None] == moments[None]

    def seen(speeds: np.ndarray) -> np.ndarray:
        fits = np.abs(offset - speeds[:, None] * time) < slack
        return ((fits.astype(int) @ of) > 0).sum(axis=1)

    speeds = np.concatenate([-SPEEDS[::-1], SPEEDS])
    votes = seen(speeds)
    if votes.max() - seen(SLOW).max() < MIN_LEAD:
        return None
    return float(np.median(speeds[votes == votes.max()]))


def tracks(sightings: Sequence[Sighting]) -> list[Track]:
    """The cars that move, each followed through all cameras."""
    usable = sorted(
        (s for s in sightings if s.away <= MAX_AWAY_M and s.box[3] < CUT_OFF),
        key=lambda s: s.time,
    )
    if not usable:
        return []
    time, along, across, away = (
        np.array([getattr(s, field) for s in usable])
        for field in ("time", "along", "across", "away")
    )
    speed = np.full(len(usable), np.nan)
    around = []
    for i in range(len(usable)):
        first, last = np.searchsorted(time, [time[i] - SPAN_S - 1e-6, time[i] + SPAN_S + 1e-6])
        near = np.arange(first, last)
        slack = _slack((away[near] + away[i]) / 2)
        beside = np.abs(across[near] - across[i]) < slack
        near, slack = near[beside], slack[beside]
        around.append((near, slack))
        found = _speed(time[near] - time[i], (along[near] - along[i], slack), time[near])
        speed[i] = np.nan if found is None else found

    group = np.arange(len(usable))

    def root(i: int) -> int:
        while group[i] != i:
            i = group[i]
        return i

    for i, (near, slack) in enumerate(around):
        # A missing speed compares as False.
        both = (speed[near] + speed[i]) / 2
        same = np.abs(along[near] - along[i] - both * (time[near] - time[i])) < slack
        for j in near[same & (np.abs(speed[near] - speed[i]) < MAX_SPEED_CHANGE)]:
            group[root(int(j))] = root(i)

    chains: dict[int, list[Sighting]] = {}
    for i in np.flatnonzero(~np.isnan(speed)):
        chains.setdefault(root(int(i)), []).append(usable[i])
    found = []
    for chain in chains.values():
        times = np.array([s.time for s in chain])
        if len(np.unique(times)) < MIN_MOMENTS:
            continue
        slope = np.polyfit(times - times[0], [s.along for s in chain], 1)[0]
        if abs(slope) * np.ptp(times) >= MIN_TRAVEL_M:
            found.append(_longer(Track(tuple(chain)), sightings))
    return found


def _longer(track: Track, sightings: Sequence[Sighting]) -> Track:
    """The track with the sightings before and after it that it leads to."""
    while True:
        times = [s.time for s in track.sightings]
        first, last = min(times) - GAP_S, max(times) + GAP_S
        known, more = {(s.name, s.box) for s in track.sightings}, []
        for s in sightings:
            if first <= s.time <= last and s.box[3] < CUT_OFF and (s.name, s.box) not in known:
                along, across = track.at(s.time)
                slack = _slack(s.away)
                if abs(s.along - along) < slack and abs(s.across - across) < slack:
                    more.append(s)
        if not more:
            return track
        track = Track(tuple(sorted([*track.sightings, *more], key=lambda s: s.time)))


def _holds(boxes: Sequence[Box], u: float, v: float) -> bool:
    return any(left <= u <= right and top <= v <= bottom for left, top, right, bottom in boxes)


def _area(box: Box) -> float:
    return (box[2] - box[0]) * (box[3] - box[1])


def _padded(box: Box) -> Box:
    left, top, right, bottom = box
    x, y = PAD * (right - left), PAD * (bottom - top)
    below = PAD_BELOW * (bottom - top)
    return max(0.0, left - x), max(0.0, top - y), min(1.0, right + x), min(1.0, bottom + below)


def covered(
    road: Road, boxes: Mapping[str, Sequence[Box]], times: Mapping[str, float]
) -> dict[str, list[Box]]:
    """By picture, what moving cars cover. ``boxes`` are all vehicles, ``times`` in seconds."""
    sightings = []
    for name, found in boxes.items():
        for box in found:
            if (at := road.stands(name, box)) is not None and abs(at[1]) <= MAX_ACROSS_M:
                sightings.append(Sighting(name, times[name], *at, box))
    out: dict[str, list[Box]] = {}
    for track in tracks(sightings):
        own = {(s.name, s.box) for s in track.sightings}
        first, last = track.sightings[0].time, track.sightings[-1].time
        for name, time in times.items():
            if not first <= time <= last:
                continue
            here = [box for box in boxes.get(name, ()) if (name, box) in own]
            if (expected := road.shows(name, *track.at(time))) is not None:
                body, away = expected
                # Something much smaller is a car further off, which this one passes.
                here += [
                    box
                    for box in boxes.get(name, ())
                    if box not in here
                    and _holds([body], (box[0] + box[2]) / 2, (box[1] + box[3]) / 2)
                    and _area(box) > MIN_SHARE * _area(body)
                ]
                if not here and away < NEAR_M:
                    here.append(body)
            if here:
                out.setdefault(name, []).extend(map(_padded, here))
    return out


# --- taking them out -----------------------------------------------------------------------------


def _times(source_dir: Path) -> dict[str, float]:
    moments = json.loads((source_dir / "source.json").read_text(encoding="utf-8"))["moments"]
    return {m["sync_id"]: m["drive_us"] / 1e6 for m in moments}


def drop_points(
    folder: Path, flat_dir: Path, solved_dir: Path, dense_dir: Path, hidden: dict[str, list[Box]]
) -> int:
    """Remove the solve's points seen on moving cars in at least half their pictures; how many."""
    road, dense = Road(folder), _times(dense_dir)
    names, when = np.array(list(dense)), np.array(list(dense.values()))
    same = {
        solved: names[np.argmin(np.abs(when - time))] for solved, time in _times(solved_dir).items()
    }
    seen_in = {}
    for image in read_images_bin(flat_dir / "sparse" / "images.bin"):
        role, solved = image.name[: -len(".jpg")].split("/")
        name = f"{role}/{same[solved]}.jpg"
        if name in hidden and name in road.poses:
            seen_in[image.image_id] = name

    def on_car(point: np.ndarray, name: str) -> bool:
        turn, shift = road.poses[name]
        width, height, (fx, fy, cx, cy) = road.lens[name]
        x, y, z = turn @ point + shift
        return z > 0 and _holds(hidden[name], (fx * x / z + cx) / width, (fy * y / z + cy) / height)

    path = folder / "sparse" / "0" / "points3D.bin"
    data, record = path.read_bytes(), struct.Struct("<QdddBBBdQ")
    (count,), at, kept = struct.unpack_from("<Q", data), 8, []
    for _ in range(count):
        head = record.unpack_from(data, at)
        track, end = head[8], at + record.size + 8 * head[8]
        pictures = struct.unpack_from(f"<{2 * track}i", data, at + record.size)[::2]
        point = np.array(head[1:4])
        if 2 * sum(on_car(point, seen_in[i]) for i in pictures if i in seen_in) < max(1, track):
            kept.append(data[at:end])
        at = end
    path.write_bytes(struct.pack("<Q", len(kept)) + b"".join(kept))
    return count - len(kept)


def _first_set(folder: Path, hidden: Mapping[str, object], out: Path) -> tuple[int, list[str]]:
    """Name the pictures so that the trainer holds out those in ``hidden`` and trains on the rest.

    It holds out every n-th picture by name. Returns n and what is held out, in order.
    """
    source = folder / "sparse" / "0"
    images = sorted(read_images_bin(source / "images.bin"), key=lambda image: image.name)
    clear = [image for image in images if image.name not in hidden]
    away = [image for image in images if image.name in hidden]
    every = len(clear) // len(away) + 1
    order, held = [], []
    for start in range(0, len(clear), every - 1):
        held.append(away[len(held) % len(away)])
        order += [held[-1], *clear[start : start + every - 1]]
    sparse = out / "sparse" / "0"
    sparse.mkdir(parents=True)
    (out / "images").mkdir()
    for name in ("cameras.bin", "points3D.bin"):
        shutil.copyfile(source / name, sparse / name)
    data = struct.pack("<Q", len(order))
    for number, image in enumerate(order, 1):
        name = f"{number:06d}.jpg"
        shutil.copyfile(folder / "images" / image.name, out / "images" / name)
        data += struct.pack("<i7di", number, *image.qvec, *image.tvec, image.camera_id)
        data += name.encode() + b"\0" + struct.pack("<Q", 0)
    (sparse / "images.bin").write_bytes(data)
    return every, [image.name for image in held]


def _fill(path: Path, render: np.ndarray, boxes: Sequence[Box]) -> None:
    """Put ``render`` (r, g, b in 0-1) in place of the boxes. Nothing of what they held is kept."""
    picture = cv2.imread(str(path))
    height, width = picture.shape[:2]
    if render.shape != picture.shape or not np.isfinite(render).all():
        raise RuntimeError("the first scene gave no usable picture")
    inside = np.zeros((height, width), np.float32)
    for left, top, right, bottom in boxes:
        rows = slice(int(top * height), int(np.ceil(bottom * height)))
        inside[rows, int(left * width) : int(np.ceil(right * width))] = 1
    share = np.maximum(cv2.GaussianBlur(inside, (0, 0), SOFT_EDGE_PX), inside)[..., None]
    out = picture * (1 - share) + render[..., ::-1].clip(0, 1) * 255 * share
    cv2.imwrite(str(path), out.round().astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])


def remove(
    net,
    folder: Path,
    flat_dir: Path,
    solved_dir: Path,
    dense_dir: Path,
    work: Path,
    config: TrainerConfig,
    train: Callable[[Path, Path, TrainerConfig, Callable[[Any], None]], object],
    *,
    cancel: Cancel = lambda: False,
) -> int:
    """Take moving cars out of the prepared pictures in ``folder``; how many pictures had one.

    ``train(folder, ply, config, finished)`` trains a scene and hands the trainer to ``finished``.
    Pictures are only changed once all the replacements are known. Where cars are in more than
    half the pictures there is too little left to fill them from, and nothing is changed.
    """
    dense, boxes = _times(dense_dir), {}
    names = sorted(image.name for image in read_images_bin(folder / "sparse" / "0" / "images.bin"))
    for name in names:
        inventory._check(cancel)
        boxes[name] = detect(net, cv2.imread(str(folder / "images" / name)))
    times = {name: dense[name[: -len(".jpg")].split("/")[1]] for name in names}
    hidden = covered(Road(folder), boxes, times)
    if not hidden or 2 * len(hidden) > len(names):
        return 0
    drop_points(folder, flat_dir, solved_dir, dense_dir, hidden)
    every, held = _first_set(folder, hidden, work)
    renders: dict[str, np.ndarray] = {}

    def finished(trainer: Any) -> None:
        for index, name in enumerate(held[: len(hidden)]):
            renders[name] = np.asarray(trainer.render(index, True))

    first = replace(
        config,
        iterations=FIRST_ITERATIONS,
        refine_stop_iter=FIRST_ITERATIONS // 2,
        benchmark_heldout_split=True,
        benchmark_test_every=every,
    )
    train(work, work / "first.ply", first, finished)
    for name, found in hidden.items():
        inventory._check(cancel)
        _fill(folder / "images" / name, renders[name], found)
    shutil.rmtree(work)
    return len(hidden)
