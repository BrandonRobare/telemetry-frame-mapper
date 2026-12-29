"""Pure-numpy loader for COLMAP sparse reconstruction models.

Reads the sparse model that ``_run_colmap`` (backend/services/reconstruction/colmap.py)
leaves in ``colmap_dir/sparse/0/``. The COLMAP mapper writes a BIN model there
and ``model_converter`` adds TXT copies alongside it, so :func:`read_model`
prefers BIN and falls back to TXT.

This module deliberately depends on the standard library and numpy only — no
torch, no gsplat, no COLMAP Python bindings, no other ``backend`` imports — so
the splat trainer can consume camera poses and sparse points in any
environment, including CI without GPU or COLMAP installed.

Binary layouts follow COLMAP's documented format
(https://colmap.github.io/format.html). All multi-byte values are
little-endian:

``cameras.bin``
    ``<Q`` camera count, then per camera ``<iiQQ`` (camera_id, model_id,
    width, height) followed by ``num_params`` ``<d`` values. The parameter
    count is derived from the model id.

``images.bin``
    ``<Q`` image count, then per image a ``<idddddddi`` header (image_id,
    qw, qx, qy, qz, tx, ty, tz, camera_id), a null-terminated name, and
    ``<Q`` num_points2D followed by ``24 * num_points2D`` bytes of 2D point
    observations (x ``<d``, y ``<d``, point3D_id ``<Q``), which are skipped.

``points3D.bin``
    ``<Q`` point count, then per point ``<QdddBBBdQ`` (point3D_id, x, y, z,
    r, g, b, reprojection_error, track_length) followed by
    ``8 * track_length`` bytes of track elements, which are skipped.

Quaternions are COLMAP convention: ``wxyz`` order, encoding the world->camera
rotation; ``tvec`` is the world->camera translation.

Only distortion-free camera models are supported (the reconstruction
workspace uses a single PINHOLE camera and never runs ``image_undistorter``):
PINHOLE (model id 1, params fx fy cx cy) and SIMPLE_PINHOLE (model id 0,
params f cx cy). Any other model raises ``RuntimeError`` naming the model.

Workspace images are staged as ``<session_id>_<filename>``
(:func:`workspace_image_name`), and every reader that maps a model's image
names back to ``Image`` rows goes through :func:`images_by_workspace_name`.
"""

from __future__ import annotations

import struct
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path, PureWindowsPath
from typing import TypeVar

import numpy as np

_ImageT = TypeVar("_ImageT")

# Supported (distortion-free) COLMAP camera models: model id -> (name, num_params).
_SUPPORTED_CAMERA_MODELS: dict[int, tuple[str, int]] = {
    0: ("SIMPLE_PINHOLE", 3),  # f, cx, cy
    1: ("PINHOLE", 4),  # fx, fy, cx, cy
}

SUPPORTED_CAMERA_MODEL_NAMES: dict[str, int] = {
    name: num_params for name, num_params in _SUPPORTED_CAMERA_MODELS.values()
}

# Full COLMAP model-id table, used only to name unsupported models in errors.
_CAMERA_MODEL_ID_TO_NAME: dict[int, str] = {
    0: "SIMPLE_PINHOLE",
    1: "PINHOLE",
    2: "SIMPLE_RADIAL",
    3: "RADIAL",
    4: "OPENCV",
    5: "OPENCV_FISHEYE",
    6: "FULL_OPENCV",
    7: "FOV",
    8: "SIMPLE_RADIAL_FISHEYE",
    9: "RADIAL_FISHEYE",
    10: "THIN_PRISM_FISHEYE",
}


@dataclass(frozen=True)
class ColmapCamera:
    camera_id: int
    model: str
    width: int
    height: int
    params: np.ndarray  # PINHOLE: fx fy cx cy; SIMPLE_PINHOLE: f cx cy


@dataclass(frozen=True)
class ColmapImage:
    image_id: int
    qvec: np.ndarray  # wxyz quaternion, world->cam rotation
    tvec: np.ndarray  # world->cam translation
    camera_id: int
    name: str


@dataclass(frozen=True)
class ColmapModel:
    cameras: dict[int, ColmapCamera]
    images: list[ColmapImage]
    points_xyz: np.ndarray  # (P, 3) float64
    points_rgb: np.ndarray  # (P, 3) uint8


def _unsupported_model_error(model: str) -> RuntimeError:
    return RuntimeError(
        f"Unsupported COLMAP camera model: {model}. "
        "Only PINHOLE and SIMPLE_PINHOLE are supported."
    )


def _camera_model_from_id(model_id: int) -> tuple[str, int]:
    """Return (model name, num_params) for a supported model id, else raise."""
    if model_id in _SUPPORTED_CAMERA_MODELS:
        return _SUPPORTED_CAMERA_MODELS[model_id]
    raise _unsupported_model_error(
        _CAMERA_MODEL_ID_TO_NAME.get(model_id, f"model id {model_id}")
    )


def _num_params_for_name(model_name: str) -> int:
    """Return num_params for a supported model name, else raise."""
    if model_name in SUPPORTED_CAMERA_MODEL_NAMES:
        return SUPPORTED_CAMERA_MODEL_NAMES[model_name]
    raise _unsupported_model_error(model_name)


def _unpack(fmt: str, data: bytes, offset: int) -> tuple[tuple, int]:
    """Unpack ``fmt`` from ``data`` at ``offset``; return (values, new offset)."""
    try:
        values = struct.unpack_from(fmt, data, offset)
    except struct.error as exc:
        raise ValueError("truncated COLMAP binary record") from exc
    return values, offset + struct.calcsize(fmt)


# ---------------------------------------------------------------------------
# BIN readers
# ---------------------------------------------------------------------------


def read_cameras_bin(path: Path) -> dict[int, ColmapCamera]:
    """Parse ``cameras.bin`` into a dict keyed by camera id."""
    data = path.read_bytes()
    (num_cameras,), offset = _unpack("<Q", data, 0)
    cameras: dict[int, ColmapCamera] = {}
    for _ in range(num_cameras):
        (camera_id, model_id, width, height), offset = _unpack("<iiQQ", data, offset)
        model_name, num_params = _camera_model_from_id(model_id)
        params = np.frombuffer(data, dtype="<f8", count=num_params, offset=offset)
        offset += 8 * num_params
        cameras[camera_id] = ColmapCamera(
            camera_id=camera_id,
            model=model_name,
            width=int(width),
            height=int(height),
            params=params.astype(np.float64),
        )
    if offset != len(data):
        raise ValueError("cameras.bin does not end at a complete record boundary")
    return cameras


def read_images_bin(path: Path) -> list[ColmapImage]:
    """Parse ``images.bin``; per-image 2D point observations are skipped."""
    data = path.read_bytes()
    (num_images,), offset = _unpack("<Q", data, 0)
    images: list[ColmapImage] = []
    for _ in range(num_images):
        fields, offset = _unpack("<idddddddi", data, offset)
        image_id = int(fields[0])
        qvec = np.array(fields[1:5], dtype=np.float64)
        tvec = np.array(fields[5:8], dtype=np.float64)
        camera_id = int(fields[8])
        name_end = data.index(b"\x00", offset)
        name = data[offset:name_end].decode("utf-8")
        offset = name_end + 1
        (num_points2d,), offset = _unpack("<Q", data, offset)
        offset += 24 * num_points2d  # skip (x: d, y: d, point3D_id: Q) per 2D point
        images.append(
            ColmapImage(image_id=image_id, qvec=qvec, tvec=tvec, camera_id=camera_id, name=name)
        )
    if offset != len(data):
        raise ValueError("images.bin does not end at a complete record boundary")
    return images


def read_points3d_bin(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Parse ``points3D.bin`` into (xyz float64 (P,3), rgb uint8 (P,3)).

    Reprojection errors and track elements are skipped.
    """
    data = path.read_bytes()
    (num_points,), offset = _unpack("<Q", data, 0)
    # A corrupt count must not size the arrays below before a record is read.
    if len(data) < offset + num_points * struct.calcsize("<QdddBBBdQ"):
        raise ValueError("truncated COLMAP binary record")
    xyz = np.empty((num_points, 3), dtype=np.float64)
    rgb = np.empty((num_points, 3), dtype=np.uint8)
    for i in range(num_points):
        fields, offset = _unpack("<QdddBBBdQ", data, offset)
        xyz[i] = fields[1:4]
        rgb[i] = fields[4:7]
        track_length = int(fields[8])
        offset += 8 * track_length  # skip (image_id: i, point2D_idx: i) per track element
    if offset != len(data):
        raise ValueError("points3D.bin does not end at a complete record boundary")
    return xyz, rgb


# ---------------------------------------------------------------------------
# TXT readers (line conventions mirror _read_colmap_points3d and
# _store_reprojection_errors in backend/services/reconstruction/diagnostics.py)
# ---------------------------------------------------------------------------


def read_cameras_txt(path: Path) -> dict[int, ColmapCamera]:
    """Parse ``cameras.txt`` (CAMERA_ID MODEL WIDTH HEIGHT PARAMS[])."""
    cameras: dict[int, ColmapCamera] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        camera_id = int(parts[0])
        model_name = parts[1]
        num_params = _num_params_for_name(model_name)
        params = np.array([float(p) for p in parts[4 : 4 + num_params]], dtype=np.float64)
        cameras[camera_id] = ColmapCamera(
            camera_id=camera_id,
            model=model_name,
            width=int(parts[2]),
            height=int(parts[3]),
            params=params,
        )
    return cameras


def read_images_txt(path: Path) -> list[ColmapImage]:
    """Parse ``images.txt`` (two lines per image; the 2D point line is skipped)."""
    images: list[ColmapImage] = []
    text = path.read_text(encoding="utf-8")
    raw_lines = [line for line in text.splitlines() if not line.startswith("#")]
    i = 0
    while i < len(raw_lines):
        header = raw_lines[i].strip()
        i += 1
        if not header:
            continue
        parts = header.split(maxsplit=9)  # a file name can have spaces
        images.append(
            ColmapImage(
                image_id=int(parts[0]),
                qvec=np.array([float(v) for v in parts[1:5]], dtype=np.float64),
                tvec=np.array([float(v) for v in parts[5:8]], dtype=np.float64),
                camera_id=int(parts[8]),
                name=parts[9],
            )
        )
        i += 1  # skip the POINTS2D[] line that follows each image header
    return images


def read_points3d_txt(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Parse ``points3D.txt`` into (xyz float64 (P,3), rgb uint8 (P,3))."""
    xyz: list[list[float]] = []
    rgb: list[list[int]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 7:
            continue
        xyz.append([float(parts[1]), float(parts[2]), float(parts[3])])
        rgb.append([int(parts[4]), int(parts[5]), int(parts[6])])
    return (
        np.array(xyz, dtype=np.float64).reshape(-1, 3),
        np.array(rgb, dtype=np.uint8).reshape(-1, 3),
    )


# ---------------------------------------------------------------------------
# Workspace image names
# ---------------------------------------------------------------------------


def _safe_basename(filename: str | None) -> str:
    # A restored session bundle carries the stored filename verbatim, so never use it
    # as a path fragment. PureWindowsPath (not PurePath) strips "/", "\" and drive
    # letters on any host OS — a POSIX server may restore a Windows-authored bundle.
    return PureWindowsPath(filename or "").name


def workspace_image_name(session_id: int, filename: str | None) -> str | None:
    """Return the name an image is staged under in a COLMAP workspace, or None.

    ``<session_id>_<basename>``: ingest keeps filenames unique only within a session
    and DJI cameras restart DJI_0001.JPG numbering per card, so a multi-session run
    needs the session to tell two such frames apart. Every run is prefixed (not just
    ones with a collision) so a frame's name depends only on its own row: it cannot
    change with the rest of the frame set, and it parses back unambiguously because
    the session id is an integer. None means the filename has no usable basename.
    """
    basename = _safe_basename(filename)
    if not basename:
        return None
    return f"{session_id}_{basename}"


def images_by_workspace_name(images: Iterable[_ImageT]) -> dict[str, _ImageT]:
    """Map every name a COLMAP model may use for ``images`` back to its row.

    ``images`` are ``Image`` rows (anything with ``session_id`` and ``filename``).
    Staged names from :func:`workspace_image_name` are authoritative. A bare
    filename — a workspace staged before the session prefix existed, or a remote
    worker that stages bare names — resolves only when exactly one image has that
    basename and no staged name claims the same string, so an ambiguous name maps to
    nothing rather than to another session's frame.
    """
    images = list(images)
    by_name: dict[str, _ImageT] = {}
    for image in images:
        name = workspace_image_name(image.session_id, image.filename)
        if name is not None:
            by_name[name] = image
    basename_counts = Counter(_safe_basename(image.filename) for image in images)
    for image in images:
        basename = _safe_basename(image.filename)
        if basename and basename_counts[basename] == 1:
            by_name.setdefault(basename, image)
    return by_name


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def _pick_best_submodel(sparse_dir: Path) -> Path:
    """Return the numbered COLMAP sub-model with the most registered images.

    COLMAP can fragment a reconstruction into ``sparse/0``, ``sparse/1``, and
    subsequent directories.  All consumers of the sparse coordinate system
    must use this same selection policy.  If no numbered model exists, return
    ``sparse/0`` for mocked and incomplete workspaces.
    """
    if not sparse_dir.exists():
        return sparse_dir / "0"
    candidates = sorted(
        (
            directory
            for directory in sparse_dir.iterdir()
            if directory.is_dir() and directory.name.isdigit()
        ),
        key=lambda directory: int(directory.name),
    )
    if not candidates:
        return sparse_dir / "0"
    return max(
        candidates,
        key=lambda directory: (
            _registered_image_count(directory),
            -int(directory.name),
        ),
    )


pick_best_submodel = _pick_best_submodel  # public name for scripts/


def _registered_image_count(model_dir: Path) -> int:
    """Count registered images, preferring COLMAP's authoritative BIN model."""
    images_bin = model_dir / "images.bin"
    if images_bin.exists():
        with images_bin.open("rb") as stream:
            header = stream.read(8)
        if len(header) != 8:
            return 0
        return int(struct.unpack("<Q", header)[0])

    images_txt = model_dir / "images.txt"
    if not images_txt.exists():
        return 0
    count = 0
    for line in images_txt.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) >= 10:
            try:
                int(parts[0])
            except ValueError:
                continue
            count += 1
    return count


def read_model(sparse_dir: Path) -> ColmapModel:
    """Load a COLMAP sparse model from ``sparse_dir``, preferring BIN over TXT.

    The mapper writes BIN and ``model_converter`` adds TXT in place, so a
    finished workspace usually has both; BIN is authoritative. Raises
    ``RuntimeError`` if neither format is present and ``ValueError`` if a BIN
    file is truncated or does not end at a record boundary.
    """
    if (sparse_dir / "cameras.bin").exists():
        cameras = read_cameras_bin(sparse_dir / "cameras.bin")
        images = read_images_bin(sparse_dir / "images.bin")
        points_xyz, points_rgb = read_points3d_bin(sparse_dir / "points3D.bin")
    elif (sparse_dir / "cameras.txt").exists():
        cameras = read_cameras_txt(sparse_dir / "cameras.txt")
        images = read_images_txt(sparse_dir / "images.txt")
        points_xyz, points_rgb = read_points3d_txt(sparse_dir / "points3D.txt")
    else:
        raise RuntimeError(f"COLMAP sparse model not found in {sparse_dir}")
    return ColmapModel(
        cameras=cameras, images=images, points_xyz=points_xyz, points_rgb=points_rgb
    )


def qvec_to_rotmat(qvec: np.ndarray) -> np.ndarray:
    """Convert a wxyz quaternion to a 3x3 rotation matrix (float64).

    COLMAP stores quaternions normalized, but normalize defensively so a
    hand-built or round-tripped qvec still yields a proper rotation.
    """
    q = np.asarray(qvec, dtype=np.float64)
    w, x, y, z = q / np.linalg.norm(q)
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ],
        dtype=np.float64,
    )


def world_to_cam_matrix(image: ColmapImage) -> np.ndarray:
    """Return the 4x4 world->camera view matrix for ``image``.

    Top-left 3x3 is the rotation from ``qvec``; the last column holds
    ``tvec``: ``X_cam = R @ X_world + t``.
    """
    viewmat = np.eye(4, dtype=np.float64)
    viewmat[:3, :3] = qvec_to_rotmat(image.qvec)
    viewmat[:3, 3] = np.asarray(image.tvec, dtype=np.float64)
    return viewmat


def camera_center(image: ColmapImage) -> np.ndarray:
    """Return the camera centre in world coordinates: ``C = -R^T @ t``.

    ``qvec``/``tvec`` encode the world->camera pose (``X_cam = R @ X_world + t``),
    so the camera position in world space is ``-R^T @ t``.
    """
    rotation = qvec_to_rotmat(image.qvec)
    return -rotation.T @ np.asarray(image.tvec, dtype=np.float64)
