"""Convert one local Dashsplat instant to a static, viewer-oriented SH0 PLY."""

from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict

import numpy as np

from backend.services import ply_io
from backend.services.tesla.scene import DASHSPLAT_REVISION, EgoPose, SceneInventory

# +90 degrees about X takes east, north, up to viewer X, Z, -Y.
_ROTATION = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float32)
_FIELDS = ply_io.ply_property_names(0)
_FILE = "snapshot.ply"


class UnsupportedSceneError(ValueError):
    """A valid inventory cannot provide a static preview at this time."""


@dataclass(frozen=True)
class SnapshotLimits:
    """Caps on live Gaussians and combined PLY and receipt bytes."""

    max_rows: int = 1_000_000
    max_bytes: int = 128 * 1024**2

    def __post_init__(self):
        if any(type(n) is not int or n <= 0 for n in (self.max_rows, self.max_bytes)):
            raise ValueError("snapshot limits must be positive integers")


class CameraPose(TypedDict):
    time_s: float
    position: list[float]
    forward: list[float]
    up: list[float]


@dataclass(frozen=True)
class SceneReceipt:
    source_sha256: str
    time_s: float
    input_count: int
    count: int
    size_bytes: int
    sha256: str
    bounds: list[float]
    rotation: list[list[float]]
    cameras: list[CameraPose]
    excluded_layers: list[str]
    missing_ground_atlas: bool
    file: str = _FILE
    units: str = "m"
    source_frame: str = "ENU"
    layout_revision: str = DASHSPLAT_REVISION
    converter_version: int = 1
    validator_version: int = 1


def _check_cancelled(cancelled: Callable[[], bool] | None) -> None:
    if cancelled is not None and cancelled():
        raise InterruptedError("snapshot cancelled")


def _camera(pose: EgoPose, front: np.ndarray) -> CameraPose:
    cy, sy = math.cos(pose.yaw), math.sin(pose.yaw)
    cp, sp = math.cos(pose.pitch), math.sin(pose.pitch)
    cr, sr = math.cos(pose.roll), math.sin(pose.roll)
    yaw = [[cy, -sy, 0], [sy, cy, 0], [0, 0, 1]]
    pitch = [[cp, 0, sp], [0, 1, 0], [-sp, 0, cp]]
    roll = [[1, 0, 0], [0, cr, -sr], [0, sr, cr]]
    ego_to_viewer = _ROTATION @ yaw @ pitch @ roll
    # Front extrinsic columns are OpenCV right, down, forward and camera centre.
    with np.errstate(over="ignore", invalid="ignore"):
        position = _ROTATION @ np.asarray(pose.xyz, dtype=float) + ego_to_viewer @ front[:3, 3]
    if not np.isfinite(position).all():
        raise ValueError("non-finite front camera position")
    return CameraPose(
        time_s=pose.time_s,
        position=position.tolist(),
        forward=(ego_to_viewer @ front[:3, 2]).tolist(),
        up=(-ego_to_viewer @ front[:3, 1]).tolist(),
    )


def _rotate(rows: np.ndarray) -> None:
    rows[:, :3] = rows[:, :3] @ _ROTATION.T
    rows[:, 3:6] = 0  # The INRIA writer always zeroes normals.
    # Left-multiply wxyz by (1, 1, 0, 0) / sqrt(2), preserving each local scale axis.
    quats = rows[:, 13:17].astype(np.float64)
    norms = np.linalg.norm(quats, axis=1)
    if (norms == 0).any():
        raise ValueError("zero Gaussian quaternion")
    w, x, y, z = quats.T
    rows[:, 13:17] = np.column_stack((w - x, w + x, y - z, z + y)) / (math.sqrt(2) * norms[:, None])
    with np.errstate(over="ignore", under="ignore"):
        radii = np.exp(rows[:, 10:13])
    if not np.isfinite(radii).all() or (radii == 0).any():
        raise ValueError("invalid Gaussian scale")


def _select_rows(
    inventory: SceneInventory,
    time_s: float,
    limits: SnapshotLimits,
    cancelled: Callable[[], bool] | None,
) -> tuple[np.ndarray, list[str]]:
    chunks = []
    count = 0
    standing = False
    excluded = {"ground_atlas"} if inventory.has_ground_atlas else set()
    for tile in inventory.tiles:
        if tile.layer in ("mover", "predicted"):
            excluded.add(tile.layer)
            continue
        if tile.layer not in ("objects", "ground") or tile.coordinates != "ENU metres":
            raise UnsupportedSceneError("unsupported static layer or coordinate units")
        for rows in inventory.iter_rows(tile):
            _check_cancelled(cancelled)
            if not np.isfinite(rows).all():
                raise ValueError("non-finite PLY data")
            birth, death = rows[:, 17:19].astype(np.float64).T
            if (birth >= death).any():
                raise ValueError("invalid Gaussian lifetime")
            live = (birth <= time_s) & (time_s < death)
            n = int(live.sum())
            if not n:
                continue
            count += n
            if count > limits.max_rows or count * len(_FIELDS) * 4 > limits.max_bytes:
                raise ValueError("snapshot exceeds row or byte limit")
            standing |= tile.layer == "objects"
            selected = rows[live, : len(_FIELDS)]
            _rotate(selected)
            chunks.append(selected)
    if not count:
        raise UnsupportedSceneError("no live static geometry at the requested time")
    if not standing:
        raise UnsupportedSceneError("ground-only preview lacks live standing geometry")
    return np.concatenate(chunks, dtype="<f4"), sorted(excluded)


def _write_checked(path: Path, rows: np.ndarray, max_bytes: int) -> tuple[int, str]:
    count = len(rows)
    # Commit to the exact expected header and every projected channel before calling
    # the writer. The shared reader ignores normals and permits trailing bytes.
    header = (
        f"ply\nformat binary_little_endian 1.0\nelement vertex {count}\n"
        + "".join(f"property float {name}\n" for name in _FIELDS)
        + "end_header\n"
    ).encode("ascii")
    size = len(header) + rows.nbytes
    if size > max_bytes:
        raise ValueError("snapshot exceeds byte limit")
    expected = hashlib.sha256(header)
    expected.update(rows)
    cloud = ply_io.GaussianCloud(
        means=rows[:, :3],
        sh0=rows[:, 6:9],
        shN=np.empty((count, 0, 3), dtype=np.float32),
        opacities=rows[:, 9],
        scales=rows[:, 10:13],
        quats=rows[:, 13:17],
    )
    ply_io.write_3dgs_ply(path, cloud)
    if path.stat().st_size != size:
        raise ValueError("incorrect snapshot PLY length")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != expected.hexdigest():
        raise ValueError("snapshot PLY differs from validated header or rows")
    return size, digest


def _destination(inventory: SceneInventory, output_dir: Path) -> Path:
    parent = output_dir.parent.resolve(strict=True)
    if any(p.samefile(inventory.root) for p in (parent, *parent.parents)):
        raise ValueError("snapshot output must be outside the source release")
    dest = parent / output_dir.name
    if os.path.lexists(dest):
        raise FileExistsError("snapshot output must be a fresh directory")
    return dest


def build_snapshot(
    inventory: SceneInventory,
    time_s: float,
    output_dir: Path,
    limits: SnapshotLimits = SnapshotLimits(),
    *,
    cancelled: Callable[[], bool] | None = None,
) -> SceneReceipt:
    """Publish a fresh directory with a validated snapshot and local camera path."""
    if type(time_s) not in (float, int) or not 0 <= time_s <= inventory.duration_s:
        raise ValueError("snapshot time outside the front camera trajectory")
    dest = _destination(inventory, output_dir)
    _check_cancelled(cancelled)
    rows, excluded = _select_rows(inventory, time_s, limits, cancelled)
    count = len(rows)
    xyz = rows[:, :3]
    bounds = xyz.min(axis=0).tolist() + xyz.max(axis=0).tolist()
    _check_cancelled(cancelled)
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".snapshot-") as tmp:
        stage = Path(tmp)
        size, digest = _write_checked(stage / _FILE, rows, limits.max_bytes)
        del rows, xyz
        _check_cancelled(cancelled)
        source = hashlib.sha256()
        for entry in (*inventory.manifests, *inventory.tiles):
            source.update(bytes.fromhex(entry.sha256))
        cameras = []
        front = np.asarray(inventory.front_extrinsic, dtype=float)
        for pose in inventory.poses:
            _check_cancelled(cancelled)
            cameras.append(_camera(pose, front))
        receipt = SceneReceipt(
            source_sha256=source.hexdigest(),
            time_s=time_s,
            input_count=sum(tile.count for tile in inventory.tiles),
            count=count,
            size_bytes=size,
            sha256=digest,
            bounds=bounds,
            rotation=_ROTATION.tolist(),
            cameras=cameras,
            excluded_layers=excluded,
            missing_ground_atlas=not inventory.has_ground_atlas,
        )
        data = json.dumps(vars(receipt), allow_nan=False, separators=(",", ":")).encode("ascii")
        if size + len(data) > limits.max_bytes:
            raise ValueError("snapshot and receipt exceed byte limit")
        (stage / "receipt.json").write_bytes(data)
        inventory.verify_unchanged()
        _check_cancelled(cancelled)
        stage.rename(_destination(inventory, dest))
        return receipt
