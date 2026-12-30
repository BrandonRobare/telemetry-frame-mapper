"""Apple-Silicon Gaussian training through the optional ``msplat`` runtime."""

from __future__ import annotations

import gc
import json
import logging
import math
import platform
import shutil
import struct
import tempfile
import threading
import time
from collections.abc import Callable, Sized
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from functools import lru_cache
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image

from backend.services.colmap_io import (
    ColmapCamera,
    ColmapImage,
    _pick_best_submodel,
    camera_center,
    read_cameras_bin,
    read_images_bin,
    read_model,
    read_points3d_bin,
)
from backend.services.ply_io import GaussianCloud, read_3dgs_ply
from backend.services.splat_backends.base import (
    _GPU_LOCK,
    ProgressCallback,
    ReconstructionCancelled,
    TrainerConfig,
    TrainerUnavailableError,
    TrainingResult,
)
from backend.services.splat_backends.scene_view import HEIGHT, WIDTH, scene_view

logger = logging.getLogger(__name__)

_PROGRESS_START = 40.0
_PROGRESS_END = 99.0
_PROGRESS_MIN_INTERVAL_S = 2.0
# msplat 1.1.4 trains on memory it never wrote when a picture's side is not a multiple of its
# 16-pixel tile, or when a picture has fewer than 400 tiles.
_TILE = 16
_MIN_TILES = 400
_REQUIRED_API = ("GaussianTrainer", "TrainingConfig", "load_dataset", "sync")


def _load_msplat() -> Any:
    import msplat  # type: ignore[import-not-found]

    return msplat


def _platform_supported() -> bool:
    machine = platform.machine().lower()
    version = platform.mac_ver()[0]
    try:
        major = int(version.split(".", 1)[0])
    except (ValueError, IndexError):
        return False
    return platform.system() == "Darwin" and machine in {"arm64", "aarch64"} and major >= 14


@lru_cache(maxsize=1)
def is_available() -> bool:
    """Return whether the supported platform and complete native API are usable."""
    if not _platform_supported():
        return False
    try:
        runtime = _load_msplat()
    except (ImportError, OSError, RuntimeError):
        return False
    return all(callable(getattr(runtime, name, None)) for name in _REQUIRED_API)


class _ProgressThrottle:
    def __init__(self, callback: ProgressCallback) -> None:
        self._callback = callback
        self._last = -math.inf

    def __call__(self, step: str, pct: float, *, force: bool = False) -> None:
        now = time.monotonic()
        if force or now - self._last >= _PROGRESS_MIN_INTERVAL_S:
            self._last = now
            self._callback(step, pct)


def _training_pct(step: int, iterations: int) -> float:
    fraction = min(1.0, max(0.0, step / max(1, iterations)))
    return _PROGRESS_START + (_PROGRESS_END - _PROGRESS_START) * fraction


def _checkpoint_path(output_path: Path) -> Path:
    return output_path.with_suffix(output_path.suffix + ".checkpoint.msplat")


def _checkpoint_sidecar_path(output_path: Path) -> Path:
    return output_path.with_suffix(output_path.suffix + ".checkpoint.json")


def _save_cancellation_state(runtime: Any, trainer: Any, output_path: Path) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    checkpoint = _checkpoint_path(output_path)
    runtime.sync()
    trainer.save_checkpoint(str(checkpoint))
    trainer.export_ply(str(output_path))
    runtime.sync()
    _checkpoint_sidecar_path(output_path).write_text(
        json.dumps(
            {
                "reason": "cancelled_by_user",
                "completed_iterations": int(trainer.iteration),
                "gaussian_count": int(trainer.splat_count),
                "native_checkpoint": checkpoint.name,
            },
            indent=2,
        ),
        encoding="utf-8",
    )


def _native_config(
    runtime: Any,
    config: TrainerConfig,
    output_path: Path,
    *,
    freeze_densification: bool = False,
) -> Any:
    kwargs: dict[str, Any] = dict(
        iterations=config.iterations,
        sh_degree=config.sh_degree,
        sh_degree_interval=config.sh_warmup_every,
        ssim_weight=config.ssim_lambda,
        num_downscales=0,
        refine_every=config.refine_every,
        warmup_length=config.iterations + 1 if freeze_densification else config.refine_start_iter,
        reset_alpha_every=max(1, config.reset_every // max(1, config.refine_every)),
        densify_grad_thresh=math.inf if freeze_densification else config.densify_grad_threshold,
        stop_screen_size_at=config.refine_stop_iter,
        downscale_factor=float(config.downscale_factor),
        # msplat recenters/rescales COLMAP input while loading. ask it to
        # restore the original positions/log-scales on export so the produced
        # cloud stays in the COLMAP coordinate frame the application solved
        # its geo-transform against (#854).
        keep_crs=True,
        output=str(output_path.parent),
        save_every=-1,
        # msplat's own default is magenta, which shows wherever a scene stays thin,
        # such as the sky. The CUDA trainer renders over black.
        bg_color=list(config.background_color or (0.0, 0.0, 0.0)),
    )
    return runtime.TrainingConfig(**kwargs)


def _safe_sizes(
    cameras: dict[int, ColmapCamera], downscale: int
) -> tuple[dict[int, tuple[int, int]], int]:
    """What to crop each camera's pictures to, and the highest downscale with enough tiles."""
    for used in range(downscale, 0, -1):
        step = _TILE * used
        tiles = {n: (c.width // step, c.height // step) for n, c in cameras.items()}
        if all(across * down >= _MIN_TILES for across, down in tiles.values()):
            return {n: (across * step, down * step) for n, (across, down) in tiles.items()}, used
    smallest = min(cameras.values(), key=lambda c: c.width * c.height)
    raise RuntimeError(
        f"The pictures are too small to train on a Mac: {smallest.width} × {smallest.height}. "
        "Use pictures of at least 320 × 320 pixels."
    )


def _write_cropped(
    view: Path,
    selected: Path,
    pictures: Path,
    cameras: dict[int, ColmapCamera],
    images: list[ColmapImage],
    sizes: dict[int, tuple[int, int]],
    cancel: threading.Event | None,
) -> None:
    """Write the pictures without their right and bottom edge, and cameras.bin to match.

    Pixels are counted from the top left, so the lens and the poses stay as they are. The size in
    cameras.bin has to follow: msplat takes a difference for a resize and changes the lens.
    """
    data, offset = bytearray((selected / "cameras.bin").read_bytes()), 8
    for number, camera in cameras.items():
        struct.pack_into("<QQ", data, offset + 8, *sizes.get(number, (camera.width, camera.height)))
        offset += struct.calcsize("<iiQQ") + 8 * len(camera.params)
    (view / "cameras.bin").write_bytes(data)

    folder = (view / "images").resolve()

    def write(image: ColmapImage) -> None:
        if cancel is not None and cancel.is_set():
            raise ReconstructionCancelled("Cancelled by user")
        path = folder / image.name
        if ".." in path.parts or not path.is_relative_to(folder):
            raise RuntimeError(f"The COLMAP model names a picture outside its folder: {image.name}")
        path.parent.mkdir(parents=True, exist_ok=True)
        camera, (width, height) = cameras[image.camera_id], sizes[image.camera_id]
        if (width, height) == (camera.width, camera.height):
            path.symlink_to((pictures / image.name).resolve())
            return
        # COLMAP does not turn a photo by its EXIF tag, so neither may this.
        flags = cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION
        picture = cv2.imread(str(pictures / image.name), flags)
        if picture is None:
            raise RuntimeError(f"Could not read the picture {image.name}.")
        if picture.shape[:2] != (camera.height, camera.width):
            size = camera.width, camera.height
            picture = cv2.resize(picture, size, interpolation=cv2.INTER_AREA)
        if not cv2.imwrite(str(path), picture[:height, :width], [cv2.IMWRITE_JPEG_QUALITY, 98]):
            raise RuntimeError(f"Could not write a cropped copy of {image.name}. Is the disk full?")

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(write, images))


def _selected_model_view(
    colmap_dir: Path, downscale: int, cancel: threading.Event | None = None
) -> tuple[Path | None, int]:
    """Build a temporary COLMAP view of the app-selected submodel for msplat.

    msplat 1.1.4's COLMAP dispatcher resolves ``<root>/cameras.bin`` or
    ``<root>/sparse/0`` unconditionally, and its Python Dataset accepts a
    single path with images resolved from ``<root>/images``. When COLMAP
    fragmented the workspace, the application selects the submodel with the
    most registered images everywhere else (georeferencing, CUDA training,
    export); mirror that shared policy for the native loader without touching
    ``sparse/0`` by handing it a temporary symlinked view of the selected
    model (#855).

    The selected model's BIN files are parsed first and must hold at least one
    record each, so a missing, truncated or empty model fails here instead of
    reaching the native loader (#850).

    Pictures of a size that msplat handles wrongly are cropped in the view. The
    photos and the COLMAP folder are never written to.

    Returns the view directory (caller must remove it) or None when no real
    model exists and msplat's own fallback applies, and the downscale to train at.
    """
    selected = _pick_best_submodel(colmap_dir / "sparse")
    if not selected.is_dir():
        return None, downscale
    _require_binary(selected, "cameras.bin", read_cameras_bin)
    _require_binary(selected, "images.bin", read_images_bin)
    if (selected / "points3D.bin").exists() or not (selected / "points3D.ply").exists():
        _require_binary(selected, "points3D.bin", lambda path: read_points3d_bin(path)[0])
    cameras = read_cameras_bin(selected / "cameras.bin")
    images = read_images_bin(selected / "images.bin")
    in_use = {n: cameras[n] for n in {image.camera_id for image in images}}
    sizes, downscale = _safe_sizes(in_use, downscale)
    pictures = colmap_dir / "images"
    view = Path(tempfile.mkdtemp(prefix="metal-colmap-view-"))
    try:
        if all(sizes[n] == (c.width, c.height) for n, c in in_use.items()):
            (view / "cameras.bin").symlink_to(selected / "cameras.bin")
            if pictures.is_dir():
                (view / "images").symlink_to(pictures, target_is_directory=True)
        else:
            _write_cropped(view, selected, pictures, cameras, images, sizes, cancel)
        (view / "images.bin").symlink_to(selected / "images.bin")
        if (selected / "points3D.bin").exists():
            (view / "points3D.bin").symlink_to(selected / "points3D.bin")
        elif (selected / "points3D.ply").exists():
            (view / "points3D.ply").symlink_to(selected / "points3D.ply")
    except BaseException:
        shutil.rmtree(view, ignore_errors=True)
        raise
    return view, downscale


def _require_binary(selected: Path, name: str, read: Callable[[Path], Sized]) -> None:
    """Raise unless ``selected/name`` parses completely and holds a record."""
    try:
        complete = len(read(selected / name)) > 0
    except (OSError, ValueError):
        complete = False
    if not complete:
        raise RuntimeError(
            f"Metal selected COLMAP model {selected.name} requires binary {name}; "
            "re-run COLMAP or convert the selected model to BIN format."
        )


def _cloud_invalid_counts(cloud: GaussianCloud) -> dict[str, int]:
    """Count rows with non-finite or structurally invalid Gaussian values."""
    counts: dict[str, int] = {}
    for name in ("means", "scales", "quats", "opacities", "sh0", "shN"):
        values = getattr(cloud, name)
        invalid = int(np.count_nonzero(~np.isfinite(values)))
        if invalid:
            counts[name] = invalid
    # Log scales are exponentiated downstream (float32 render); a log-scale
    # whose exponent overflows float32 is an invalid export even if the stored
    # value is finite (#849/#851).
    exponentiated = np.exp(cloud.scales.astype(np.float64))
    overflowed = int(
        np.count_nonzero(~np.isfinite(exponentiated) | (exponentiated > np.finfo(np.float32).max))
    )
    if overflowed:
        counts["exponentiated_scales"] = overflowed
    # write_splat normalises by this same float32 norm; one that underflows to
    # zero or overflows to inf on finite components yields a garbage rotation.
    with np.errstate(over="ignore", under="ignore"):
        norms = np.linalg.norm(cloud.quats, axis=1)
    zero_norms = int(np.count_nonzero(norms == 0.0))
    if zero_norms:
        counts["zero_norm_quaternions"] = zero_norms
    overflowed_norms = int(
        np.count_nonzero(np.isfinite(cloud.quats).all(axis=1) & ~np.isfinite(norms))
    )
    if overflowed_norms:
        counts["non_finite_quaternion_norms"] = overflowed_norms
    return counts


def validate_exported_ply(path: Path, expected_count: int | None) -> int:
    """Reject a Metal export containing invalid Gaussian rows.

    Reads the artifact with the same parser the rest of the pipeline consumes
    and verifies every means/scale/quaternion/opacity/SH coefficient is finite,
    exponentiated scales do not overflow, float32 quaternion norms are finite
    and non-zero, and the serialized row count matches what the trainer
    reported.

    Returns the serialized row count on success. On failure it raises with
    per-field counts and leaves the artifact in place for diagnostics — an
    invalid Metal export must never be recorded as a successful
    reconstruction (#851), and invalid rows must not be dropped silently.
    """
    cloud = read_3dgs_ply(path)
    rows = int(cloud.means.shape[0])
    problems = _cloud_invalid_counts(cloud)
    mismatch = expected_count is not None and rows != int(expected_count)
    if not problems and not mismatch:
        return rows
    details = ", ".join(f"{key}={value}" for key, value in sorted(problems.items()))
    if mismatch:
        details = f"{details}, " if details else ""
        expected = int(expected_count) if expected_count is not None else "?"
        details += f"count={rows} expected={expected}"
    raise RuntimeError(
        "msplat exported an invalid splat PLY "
        f"({details}); the artifact is retained at {path} and the "
        "reconstruction is not recorded as successful"
    )


def _next_step_can_densify(trainer: Any, dataset: Any, config: TrainerConfig) -> bool:
    step = int(trainer.iteration) + 1
    reset_interval = max(
        config.refine_every,
        (config.reset_every // max(1, config.refine_every)) * config.refine_every,
    )
    return (
        step % config.refine_every == 0
        and step > config.refine_start_iter
        and step < config.iterations // 2
        and step % reset_interval > int(dataset.num_train) + config.refine_every
    )


def save_picture(rendered: Any, path: Path) -> None:
    """Save what a trainer rendered (rows of RGB from 0 to 1) as a JPEG."""
    pixels = (np.asarray(rendered).clip(0, 1) * 255).round().astype(np.uint8)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(pixels).save(path, "JPEG", quality=88)


def _write_one_camera(folder: Path, focal: float) -> None:
    """A model with only the picture's camera, and the photo and the few points msplat needs."""
    (folder / "images").mkdir()
    Image.new("RGB", (WIDTH, HEIGHT)).save(folder / "images" / "picture.png")
    lens = focal, focal, WIDTH / 2, HEIGHT / 2
    (folder / "cameras.bin").write_bytes(struct.pack("<QiiQQ4d", 1, 1, 1, WIDTH, HEIGHT, *lens))
    pose = struct.pack("<Qi7di", 1, 1, 1, 0, 0, 0, 0, 0, 0, 1)
    (folder / "images.bin").write_bytes(pose + b"picture.png\0" + struct.pack("<Q", 0))
    places = np.random.default_rng(0).normal(size=(16, 3))
    points = [struct.pack("<Q3d3BdQ", i, *p, 0, 0, 0, 0, 0) for i, p in enumerate(places, 1)]
    (folder / "points3D.bin").write_bytes(struct.pack("<Q", len(points)) + b"".join(points))


def _draw(
    runtime: Any,
    checkpoint: Path,
    loaded: np.ndarray,
    config: TrainerConfig,
    colmap_dir: Path,
    picture: Path,
) -> None:
    """Draw a trained scene from the place ``scene_view`` names. ``loaded``: where msplat put the
    photos.

    msplat only draws at the size and through the lens of a camera it has loaded. So a second
    trainer loads a model with one such camera and takes the scene from the checkpoint.
    """
    model = read_model(_pick_best_submodel(colmap_dir / "sparse"))
    view, focal = scene_view(model)
    pose = np.linalg.inv(view)
    pose[:3, 1:3] *= -1  # msplat's cameras have y up and look along -z
    # msplat moves and scales a model when it loads it.
    places = np.array([camera_center(image) for image in model.images])
    if places.shape != loaded.shape:
        raise ValueError(f"msplat loaded {len(loaded)} of {len(places)} photos")
    middle, loaded_middle = places.mean(axis=0), loaded.mean(axis=0)
    scale = np.linalg.norm(loaded - loaded_middle) / np.linalg.norm(places - middle)
    pose[:3, 3] = scale * (pose[:3, 3] - middle) + loaded_middle
    with tempfile.TemporaryDirectory(prefix="metal-picture-") as folder:
        _write_one_camera(Path(folder), focal)
        camera = runtime.load_dataset(folder, downscale_factor=1.0, eval_mode=False)
    config = replace(config, downscale_factor=1)
    trainer = runtime.GaussianTrainer(camera, _native_config(runtime, config, picture))
    trainer.load_checkpoint(str(checkpoint))
    rendered = np.asarray(trainer.render_from_pose(pose.astype(np.float32), 0))
    runtime.sync()
    save_picture(rendered, picture)


def _train(
    runtime: Any,
    colmap_dir: Path,
    output_path: Path,
    config: TrainerConfig,
    progress_cb: ProgressCallback,
    cancel: threading.Event,
    finished: Callable[[Any], None] | None = None,
    picture: Path | None = None,
) -> TrainingResult:
    progress = _ProgressThrottle(progress_cb)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    progress("loading COLMAP model", _PROGRESS_START, force=True)
    # msplat resolves sparse/0 unconditionally; mirror the app's selected
    # submodel through a temporary view directory for the load duration. After
    # load, cameras and points live in the in-memory dataset, so the view is
    # only needed until load_dataset returns.
    model_view, downscale = _selected_model_view(colmap_dir, config.downscale_factor, cancel)
    config = replace(config, downscale_factor=downscale)
    dataset_kwargs: dict[str, Any] = {
        "downscale_factor": float(config.downscale_factor),
        "eval_mode": config.benchmark_heldout_split,
    }
    if config.benchmark_heldout_split:
        dataset_kwargs["test_every"] = config.benchmark_test_every
    try:
        dataset = runtime.load_dataset(
            str(model_view if model_view is not None else colmap_dir),
            **dataset_kwargs,
        )
    finally:
        if model_view is not None:
            shutil.rmtree(model_view, ignore_errors=True)
    native_config = _native_config(runtime, config, output_path)
    trainer = runtime.GaussianTrainer(dataset, native_config)
    if int(trainer.splat_count) > config.max_gaussians:
        raise RuntimeError(
            f"COLMAP initialized {int(trainer.splat_count):,} Gaussians, exceeding the "
            f"configured max_gaussians cap of {config.max_gaussians:,}"
        )
    densification_frozen = False

    while int(trainer.iteration) < config.iterations:
        if cancel.is_set():
            progress(
                "saving cancellation checkpoint",
                _training_pct(int(trainer.iteration), config.iterations),
                force=True,
            )
            _save_cancellation_state(runtime, trainer, output_path)
            raise ReconstructionCancelled("Cancelled by user")
        # msplat 1.1.4 has no runtime densification toggle and its native step can
        # allocate up to 3x the active count. Freeze via a native checkpoint before
        # a risky refinement, then keep optimizing all remaining iterations.
        if not densification_frozen and _next_step_can_densify(trainer, dataset, config):
            next_step = int(trainer.iteration) + 1
            count = int(trainer.splat_count)
            freeze_for_budget = 3 * count > config.max_gaussians
            freeze_for_schedule = next_step >= config.refine_stop_iter
            if freeze_for_budget or freeze_for_schedule:
                progress(
                    "densification frozen; continuing optimization within Gaussian budget",
                    _training_pct(int(trainer.iteration), config.iterations),
                    force=True,
                )
                checkpoint = output_path.with_suffix(".ply.cap-freeze.msplat")
                completed_iteration = int(trainer.iteration)
                trainer.save_checkpoint(str(checkpoint))
                runtime.sync()
                trainer = None
                gc.collect()
                try:
                    frozen_config = _native_config(
                        runtime, config, output_path, freeze_densification=True
                    )
                    trainer = runtime.GaussianTrainer(dataset, frozen_config)
                    trainer.load_checkpoint(str(checkpoint))
                    loaded_iteration = int(trainer.iteration)
                    if loaded_iteration != completed_iteration:
                        raise RuntimeError(
                            "msplat restored an unexpected iteration while freezing densification"
                        )
                    runtime.sync()
                finally:
                    checkpoint.unlink(missing_ok=True)
                densification_frozen = True

        stats = trainer.step()
        # Metal command buffers are asynchronous. Synchronize before timing-derived
        # progress or completion is observable outside this backend.
        runtime.sync()
        progress(
            f"training {int(stats.iteration)}/{config.iterations}",
            _training_pct(int(stats.iteration), config.iterations),
            force=int(stats.iteration) == 1,
        )
        if int(stats.splat_count) > config.max_gaussians:
            raise RuntimeError(
                "msplat exceeded max_gaussians despite the conservative pre-densification cap"
            )

    if cancel.is_set():
        progress(
            "saving cancellation checkpoint",
            _training_pct(int(trainer.iteration), config.iterations),
            force=True,
        )
        _save_cancellation_state(runtime, trainer, output_path)
        raise ReconstructionCancelled("Cancelled by user")

    progress("exporting splat PLY", _PROGRESS_END, force=True)
    runtime.sync()
    trainer.export_ply(str(output_path))
    runtime.sync()
    # A structurally valid but non-finite PLY must never be recorded as
    # successful Metal output (#849/#851). Validate through the same parser the
    # rest of the pipeline consumes; the failed job retains the artifact.
    count = int(trainer.splat_count)
    validate_exported_ply(output_path, expected_count=count)
    if finished is not None:
        finished(trainer)
    if picture is not None:
        checkpoint = output_path.with_suffix(".ply.picture.msplat")
        try:
            poses = [dataset.camera_pose(i) for i in range(int(dataset.num_train))]
            trainer.save_checkpoint(str(checkpoint))
            runtime.sync()
            # Two trainers at once could need more memory than the training did.
            trainer = None
            gc.collect()
            _draw(runtime, checkpoint, np.array(poses)[:, :3, 3], config, colmap_dir, picture)
        except Exception:  # noqa: BLE001 - the scene is finished, with or without a picture
            logger.warning("Could not draw a picture of the scene", exc_info=True)
        finally:
            checkpoint.unlink(missing_ok=True)
    return {
        "gaussian_count": count,
        "psnr": None,
        "ssim": None,
        "training_metrics": None,
    }


class MetalMsplatBackend:
    """Native Metal trainer implementing the backend-neutral training contract."""

    def is_available(self) -> bool:
        return is_available()

    def train(
        self,
        colmap_dir: Path,
        output_path: Path,
        config: TrainerConfig,
        progress_cb: ProgressCallback,
        cancel: threading.Event,
        finished: Callable[[Any], None] | None = None,
        *,
        picture: Path | None = None,
    ) -> TrainingResult:
        """``finished`` gets the trainer once it is done, such as to render held-out pictures."""
        try:
            runtime = _load_msplat()
        except (ImportError, OSError, RuntimeError) as exc:
            raise TrainerUnavailableError(
                "The optional msplat Metal backend is unavailable. The reconstruction will "
                "complete with COLMAP sparse cloud only."
            ) from exc
        with _GPU_LOCK:
            return _train(
                runtime, colmap_dir, output_path, config, progress_cb, cancel, finished, picture
            )


METAL_MSPLAT_BACKEND = MetalMsplatBackend()
