"""Read-only inspection of Dashsplat releases. See docs/tesla/SCENE_FORMAT.md."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path
from typing import BinaryIO, ClassVar

import numpy as np

from backend.core.paths import confine_path
from backend.services.ply_io import ply_property_names

DASHSPLAT_REVISION = "56c652ff96df4667009f3e7e2bb30985e1963c2f"
_MAX_JSON_BYTES = 16 * 1024**2
_MAX_FILES = 4096
_MAX_ROWS = 100_000_000
_MAX_TILE_ROWS = 10_000_000
_CHUNK_ROWS = 16_384
_FIELDS = (*ply_property_names(0), "t_birth", "t_death", "e0", "s1", "e1", "s2", "e2")
_PREFIX = b"ply\nformat binary_little_endian 1.0\nelement vertex "
_PROPERTIES = ("".join(f"property float {key}\n" for key in _FIELDS) + "end_header\n").encode()


@dataclass(frozen=True)
class SourceFile:
    name: str
    size_bytes: int
    sha256: str
    _identity: tuple[int, ...] = field(repr=False)


@dataclass(frozen=True)
class Tile(SourceFile):
    tile_id: str
    layer: str
    count: int
    bounds: tuple[float, ...]
    record_bytes: ClassVar[int] = len(_FIELDS) * 4
    sh_degree: ClassVar[int] = 0
    time_base: ClassVar[str] = "front-camera seconds"

    @property
    def coordinates(self) -> str:
        return "object-local metres" if self.layer in ("mover", "predicted") else "ENU metres"


@dataclass(frozen=True)
class EgoPose:
    time_s: float
    xyz: tuple[float, float, float]
    yaw: float
    pitch: float
    roll: float


@dataclass(frozen=True)
class SceneInventory:
    root: Path = field(repr=False)
    _directory: tuple[int, int] = field(repr=False)
    manifests: tuple[SourceFile, ...]
    tiles: tuple[Tile, ...]
    poses: tuple[EgoPose, ...] = field(repr=False)
    front_extrinsic: tuple[tuple[float, ...], ...]
    duration_s: float

    @property
    def has_ground_atlas(self) -> bool:
        """Presence of the atlas index. Texture files are outside inspection scope."""
        return any(entry.name == "ground/ground.json" for entry in self.manifests)

    def verify_unchanged(self) -> None:
        """Before publishing a derived artifact, recheck every input, even excluded layers."""
        if _directory(self.root) != self._directory:
            raise ValueError("release directory changed")
        known = {entry.name for entry in self.manifests}
        for name in ("ground/ground.json", "objects.json"):
            if _confined(self.root, name).exists() != (name in known):
                raise ValueError("scene manifests changed")
        for entry in (*self.manifests, *self.tiles):
            with _open(self.root, entry.name, entry) as (stream, _):
                if hashlib.file_digest(stream, "sha256").hexdigest() != entry.sha256:
                    raise ValueError("scene content changed")
        if _directory(self.root) != self._directory:
            raise ValueError("release directory changed")

    def iter_rows(self, tile: Tile) -> Iterator[np.ndarray]:
        """Exhaust the iterator to verify the digest before using the result."""
        if tile not in self.tiles or _directory(self.root) != self._directory:
            raise ValueError("unknown tile or changed release")
        with _open(self.root, tile.name, tile) as (stream, _):
            _, header = _header(stream, tile.size_bytes, tile.count)
            digest = hashlib.sha256(header)
            for rows in _chunks(stream, tile.count):
                digest.update(rows)
                yield rows
            if digest.hexdigest() != tile.sha256:
                raise ValueError("tile content changed")


def _directory(root: Path) -> tuple[int, int]:
    try:
        info = root.lstat()
    except OSError:
        raise ValueError("missing or changed release directory") from None
    if not stat.S_ISDIR(info.st_mode) or (hasattr(root, "is_junction") and root.is_junction()):
        raise ValueError("select a physical release directory, aliases are unsupported")
    return info.st_dev, info.st_ino


def _confined(root: Path, name: str) -> Path:
    try:
        return confine_path(root / name, root, reject_aliases=True)
    except (OSError, ValueError):
        raise ValueError("scene path outside release or contains an alias") from None


def _identity(info: os.stat_result) -> tuple[int, ...]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def _open(root: Path, name: str, expected: SourceFile | None = None):
    path = _confined(root, name)
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("scene inputs must be regular files without aliases")
        stamp = _identity(info)
        if expected and expected._identity != stamp:
            raise ValueError("scene file changed")
        with path.open("rb") as stream:
            if _identity(os.fstat(stream.fileno())) != stamp:
                raise ValueError("scene file changed while opening")
            yield stream, info
            if _identity(os.fstat(stream.fileno())) != stamp or _identity(path.lstat()) != stamp:
                raise ValueError("scene file changed while reading")
    except OSError:
        raise ValueError("missing, unreadable or changed scene file") from None


def _manifest(root: Path, name: str, files: list[SourceFile]) -> dict:
    with _open(root, name) as (stream, info):
        if not 0 < info.st_size <= _MAX_JSON_BYTES:
            raise ValueError("invalid manifest length")
        data = stream.read(info.st_size)
    files.append(SourceFile(name, len(data), hashlib.sha256(data).hexdigest(), _identity(info)))
    try:
        obj = json.loads(data)
    except (ValueError, RecursionError):
        raise ValueError("invalid scene JSON") from None
    if not isinstance(obj, dict):
        raise ValueError("expected a JSON object")
    return obj


def _header(stream: BinaryIO, size: int, expected: int | None) -> tuple[int, bytes]:
    if stream.read(len(_PREFIX)) != _PREFIX:
        raise ValueError("unsupported PLY layout")
    line = stream.readline(12)
    if not re.fullmatch(rb"[1-9][0-9]{0,7}\n", line):
        raise ValueError("implausible PLY vertex count")
    count = int(line)
    if count > _MAX_TILE_ROWS or (expected is not None and count != expected):
        raise ValueError("implausible or inconsistent PLY vertex count")
    if stream.read(len(_PROPERTIES)) != _PROPERTIES:
        raise ValueError("unsupported PLY layout")
    header = _PREFIX + line + _PROPERTIES
    if size != len(header) + count * Tile.record_bytes:
        raise ValueError("incorrect PLY body length")
    return count, header


def _chunks(stream: BinaryIO, count: int) -> Iterator[np.ndarray]:
    while count:
        n = min(_CHUNK_ROWS, count)
        data = stream.read(n * Tile.record_bytes)
        if len(data) != n * Tile.record_bytes:
            raise ValueError("PLY body length changed")
        yield np.frombuffer(data, dtype="<f4").reshape(n, len(_FIELDS))
        count -= n


def _number(value) -> bool:
    return type(value) in (int, float) and abs(value) <= sys.float_info.max


def _vector(values, n: int) -> bool:
    return isinstance(values, list) and len(values) == n and all(map(_number, values))


def _trajectory(data: dict, columns: tuple[str, ...]) -> None:
    times = data.get("t")
    if not isinstance(times, list) or not 2 <= len(times) <= 200_000:
        raise ValueError("unsupported trajectory length")
    if not all(_vector(data.get(key), len(times)) for key in ("t", *columns)):
        raise ValueError("invalid trajectory columns")
    if any(a >= b for a, b in pairwise(times)):
        raise ValueError("trajectory times must increase")


def _front_pose(rig: dict) -> tuple[tuple[float, ...], ...]:
    try:
        matrix = rig["cameras"]["front"]["T_ego_cam"]
    except (KeyError, TypeError):
        raise ValueError("missing front camera extrinsic") from None
    if not isinstance(matrix, list) or len(matrix) != 4 or not all(_vector(r, 4) for r in matrix):
        raise ValueError("invalid front camera extrinsic")
    rotation = np.asarray(matrix, dtype=float)[:3, :3]
    if (
        matrix[3] != [0, 0, 0, 1]
        or np.abs(rotation).max() > 1.00001
        or not np.allclose(rotation.T @ rotation, np.eye(3), atol=1e-5)
        or np.linalg.det(rotation) < 0
    ):
        raise ValueError("front extrinsic requires a proper rotation")
    return tuple(tuple(row) for row in matrix)


def _tile(
    root: Path, name: str, tile_id: str, layer: str, remaining: int, expected: int | None = None
) -> Tile:
    with _open(root, name) as (stream, info):
        count, header = _header(stream, info.st_size, expected)
        if count > remaining:
            raise ValueError("total scene row count exceeds limit")
        digest = hashlib.sha256(header)
        low, high = np.full(3, np.inf), np.full(3, -np.inf)
        for rows in _chunks(stream, count):
            if not np.isfinite(rows).all():
                raise ValueError("non-finite PLY data")
            digest.update(rows)
            low = np.minimum(low, rows[:, :3].min(axis=0))
            high = np.maximum(high, rows[:, :3].max(axis=0))
    return Tile(
        name,
        info.st_size,
        digest.hexdigest(),
        _identity(info),
        tile_id,
        layer,
        count,
        tuple(map(float, (*low, *high))),
    )


class _TileSet:
    """The scene's PLY files, inspected one at a time against shared path and row limits."""

    def __init__(self, root: Path):
        self.root = root
        self.tiles: list[Tile] = []
        self._seen: set[str] = set()
        self._remaining = _MAX_ROWS

    def add(self, name, tid: str, layer: str, count: int | None = None) -> Tile:
        folder = "tiles" if layer in ("objects", "ground") else "objects"
        if not isinstance(name, str) or not re.fullmatch(
            rf"{folder}/[\w.-]{{1,192}}\.ply", name, re.ASCII
        ):
            raise ValueError("unsupported tile path")
        if name.casefold() in self._seen:
            raise ValueError("duplicate tile path")
        if len(self.tiles) >= _MAX_FILES:
            raise ValueError("scene file count exceeds limit")
        self._seen.add(name.casefold())
        tile = _tile(self.root, name, tid, layer, self._remaining, count)
        self._remaining -= tile.count
        self.tiles.append(tile)
        return tile


def _add_map_tiles(found: _TileSet, entries: list) -> None:
    ids = set()
    for entry in entries:
        if (
            not isinstance(entry, dict)
            or entry.get("kind") != "static"
            or entry.get("layer") not in ("ground", "objects")
        ):
            raise ValueError("unsupported map tile kind or layer")
        tid = entry.get("id")
        if not isinstance(tid, str) or not tid or tid in ids:
            raise ValueError("invalid or duplicate map tile ID")
        ids.add(tid)
        count = entry.get("count")
        if type(count) is not int or not 0 < count <= _MAX_TILE_ROWS:
            raise ValueError("implausible map tile count")
        tile = found.add(entry.get("file"), tid, entry["layer"], count)
        box = entry.get("bbox")
        if not _vector(box, 6) or tile.bounds != tuple(box):
            raise ValueError("map bounds disagree with PLY")


def _add_movers(found: _TileSet, objects: list) -> None:
    ids = set()
    for obj in objects:
        if not isinstance(obj, dict) or not isinstance(obj.get("track"), dict):
            raise ValueError("unsupported moving object")
        if type(obj.get("id")) not in (str, int) or not str(obj["id"]) or str(obj["id"]) in ids:
            raise ValueError("invalid or duplicate mover ID")
        tid = str(obj["id"])
        ids.add(tid)
        _trajectory(obj["track"], ("x", "y", "z", "yaw"))
        found.add(obj.get("file"), tid, "mover")
        if obj.get("predicted_file") is not None:
            found.add(obj["predicted_file"], tid, "predicted")


def _inspect_tiles(root: Path, entries: list, objects: list) -> tuple[Tile, ...]:
    if not isinstance(entries, list) or not entries or not isinstance(objects, list):
        raise ValueError("unsupported scene without map tiles")
    if len(entries) + len(objects) > _MAX_FILES:
        raise ValueError("scene file count exceeds limit")
    found = _TileSet(root)
    _add_map_tiles(found, entries)
    _add_movers(found, objects)
    return tuple(found.tiles)


def inspect_scene(root: Path) -> SceneInventory:
    """Pin a physical release and inventory only its manifests and referenced PLY files."""
    directory = _directory(root)
    root = root.resolve(strict=True)
    manifests: list[SourceFile] = []
    if not _confined(root, "map.json").is_file():
        raise ValueError("missing map.json, cache-only scenes are unsupported")
    scene = _manifest(root, "map.json", manifests)
    drive = _manifest(root, "drive.json", manifests)
    front = _front_pose(_manifest(root, "rig.json", manifests))
    _trajectory(drive, ("x", "y", "z", "yaw", "pitch", "roll"))
    duration = drive.get("duration")
    # export_drive rounds t to four decimal places but retains the original duration.
    if (
        not _number(duration)
        or drive["t"][0] != 0
        or not math.isclose(drive["t"][-1], duration, abs_tol=0.00005)
    ):
        raise ValueError("invalid front-camera time base")
    poses = tuple(
        EgoPose(t, (x, y, z), yaw, pitch, roll)
        for t, x, y, z, yaw, pitch, roll in zip(
            drive["t"],
            drive["x"],
            drive["y"],
            drive["z"],
            drive["yaw"],
            drive["pitch"],
            drive["roll"],
            strict=True,
        )
    )
    movers = []
    if _confined(root, "objects.json").exists():
        movers = _manifest(root, "objects.json", manifests).get("objects")
    if _confined(root, "ground/ground.json").exists():
        _manifest(root, "ground/ground.json", manifests)
    tiles = _inspect_tiles(root, scene.get("tiles"), movers)
    if _directory(root) != directory:
        raise ValueError("release directory changed")
    return SceneInventory(root, directory, tuple(manifests), tiles, poses, front, duration)
