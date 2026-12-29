"""COLMAP workspace, subprocess runner and registration results."""

from __future__ import annotations

import logging
import math
import os
import shutil
import subprocess
import threading
from pathlib import Path

from backend.core.config import get_config, get_reconstruction_config, get_remote_worker_config
from backend.db.models import Image
from backend.services.camera_calibration import calibration_profile_for_images
from backend.services.colmap_io import _pick_best_submodel, workspace_image_name
from backend.services.reconstruction.state import _ERROR_MSG_MAX_CHARS

logger = logging.getLogger(__name__)

# Tracks the running COLMAP subprocess per reconstruction so cancel can
# terminate it immediately instead of waiting for the current step to finish.
_running_subprocess: dict[int, subprocess.Popen] = {}
_running_subprocess_lock = threading.Lock()


def _kill_running_subprocess(reconstruction_id: int) -> None:
    """Terminate the running COLMAP subprocess for the reconstruction, if any."""
    with _running_subprocess_lock:
        proc = _running_subprocess.pop(reconstruction_id, None)
    if proc is None:
        return
    try:
        proc.terminate()  # TerminateProcess on Windows — sufficient for COLMAP
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
    except Exception:
        logger.exception("Could not stop COLMAP for reconstruction %s", reconstruction_id)


def _write_colmap_workspace(colmap_dir: Path, images: list) -> None:
    """Create COLMAP workspace directory structure and seed cameras.txt."""
    images_dir = colmap_dir / "images"
    images_dir.mkdir(parents=True, exist_ok=True)
    (colmap_dir / "sparse").mkdir(parents=True, exist_ok=True)

    cfg = get_config()
    recon_cfg = get_reconstruction_config()
    calibration = calibration_profile_for_images(
        images,
        recon_cfg.get("camera_profiles", []),
        cfg.image_width_px,
        cfg.image_height_px,
        cfg.fov_horizontal_deg,
        cfg.fov_vertical_deg,
        recon_cfg.get("camera_model", "PINHOLE"),
    )
    camera_model = calibration["suggested_colmap_camera_model"]
    width = int(calibration["width"])
    height = int(calibration["height"])
    f_px = calibration.get("focal_px") or (width / 2) / math.tan(
        math.radians(cfg.fov_horizontal_deg / 2)
    )
    cx = width / 2
    cy = height / 2
    cameras_txt = colmap_dir / "cameras.txt"
    if camera_model == "SIMPLE_PINHOLE":
        # SIMPLE_PINHOLE: 3 params — f cx cy
        params_str = f"{f_px:.4f} {cx:.4f} {cy:.4f}"
    else:
        # PINHOLE (default): 4 params — fx fy cx cy
        params_str = f"{f_px:.4f} {f_px:.4f} {cx:.4f} {cy:.4f}"
    cameras_txt.write_text(
        "# Camera list with one line of data per camera:\n"
        "#   CAMERA_ID, MODEL, WIDTH, HEIGHT, PARAMS[]\n"
        f"1 {camera_model} {width} {height} {params_str}\n"
    )

    staged: set[str] = set()
    missing: list[str] = []
    for img in images:
        src = Path(img.filepath)
        # Session-prefixed so two sessions' DJI_0001.JPG both reach COLMAP. The name is
        # also confined to a basename: a restored session bundle carries the stored
        # filename verbatim, so "../../../config.yaml" would otherwise escape the
        # workspace on the copy2 fallback below.
        name = workspace_image_name(img.session_id, img.filename)
        if name is None:
            continue
        if name in staged:
            # Only reachable if one session holds the same filename twice, which
            # ingest prevents; say so rather than dropping a frame silently.
            logger.warning("COLMAP workspace name %s is already staged; skipping", name)
            continue
        staged.add(name)
        dest = images_dir / name
        if dest.exists():  # staged by an earlier attempt at this reconstruction
            continue
        if not src.is_file():
            missing.append(src.name)
            continue
        dest.unlink(missing_ok=True)  # a link left by an earlier attempt, now broken
        try:
            os.symlink(src.resolve(), dest)
        except (OSError, NotImplementedError):
            shutil.copy2(src, dest)
    if missing:
        # A link to nothing would only fail later, inside COLMAP, without a reason (#969).
        raise ValueError(
            f"{len(missing)} of {len(images)} original photos could not be found "
            f"(for example {missing[0]}). Reconnect the drive or card they were imported "
            "from, or import them again."
        )


def photos_of_another_size(images: list[Image]) -> tuple[int, Image | None]:
    """How many photos COLMAP will leave out for their size, and the photo it goes by.

    With one shared camera, COLMAP keeps the size of the first photo by file name, even if
    most have another one. It skips the rest and still exits with 0 (checked with 4.2.1).
    A remote worker has its own settings, so nothing is claimed about it.
    """
    if (
        not get_reconstruction_config().get("single_camera", True)
        or get_remote_worker_config()["enabled"]
    ):
        return 0, None
    sized = [
        img for img in images
        if img.width and img.height and workspace_image_name(img.session_id, img.filename)
    ]
    if not sized:
        return 0, None
    first = min(sized, key=lambda img: workspace_image_name(img.session_id, img.filename))
    size = (first.width, first.height)
    return sum((img.width, img.height) != size for img in sized), first


# The matchers the settings accept: (COLMAP subcommand, guided matching enabled).
COLMAP_MATCHERS = {
    "exhaustive": ("exhaustive_matcher", False),
    "exhaustive_guided": ("exhaustive_matcher", True),
    "sequential": ("sequential_matcher", False),
    "sequential_guided": ("sequential_matcher", True),
}


def _colmap_matcher_command(matcher_key: str) -> tuple[str, bool]:
    """Return (COLMAP matcher subcommand, guided_matching_enabled)."""
    return COLMAP_MATCHERS.get(matcher_key, COLMAP_MATCHERS["exhaustive"])


def _step_failure(step_name: str, returncode: int, stderr: str) -> str:
    if returncode == -9:
        # SIGKILL: Linux sends it when memory runs out, and COLMAP cannot say so itself.
        return (
            f"The system stopped COLMAP {step_name}, most likely because the computer ran "
            "out of memory. Close other programs or lower COLMAP threads in Settings, "
            "then try again."
        )
    # COLMAP prints its settings first and the reason it stopped last.
    message = f"COLMAP {step_name} failed: "
    return message + stderr[len(message) - _ERROR_MSG_MAX_CHARS:]


def _run_colmap(
    colmap_dir: Path,
    progress_cb,
    cancel: threading.Event,
    *,
    reconstruction_id: int | None = None,
    images_have_gps: bool = False,
    image_count: int = 0,
) -> int | None:
    """Run COLMAP feature_extractor → matcher → mapper pipeline.

    Returns the number of registered images, or None if cancelled before completion.

    When COLMAP 4.x capabilities are detected and the session has GPS data
    with at least ``spatial_matcher_min_images`` images, the spatial_matcher
    is used instead of the configured matcher (O(N·k) vs O(N²)).  The
    ``mapper`` config key selects the mapper backend: ``incremental`` (default)
    or ``global`` (GLOMAP, gated on capability).
    """
    from backend.services.colmap_capabilities import cpu_options, extraction_thread_options
    from backend.services.colmap_capabilities import get_capabilities as _colmap_cap

    db_path = str(colmap_dir / "database.db")
    image_path = str(colmap_dir / "images")
    output_path = str(colmap_dir / "sparse")
    output_dir = Path(output_path)
    cfg = get_reconstruction_config()

    camera_model = cfg.get("camera_model", "PINHOLE")
    single_camera = "1" if cfg.get("single_camera", True) else "0"
    matcher_key = cfg.get("matcher", "exhaustive")
    mapper_key = cfg.get("mapper", "incremental")
    spatial_min = int(cfg.get("spatial_matcher_min_images", 150))

    # Resolve feature flags from capability probe
    colmap_info = _colmap_cap()
    features: dict = colmap_info.get("features", {})  # type: ignore[assignment]

    # GPS-primed spatial_matcher selection
    if (
        images_have_gps
        and image_count >= spatial_min
        and features.get("spatial_matcher")
    ):
        colmap_matcher = "spatial_matcher"
        guided_matching = False
    else:
        colmap_matcher, guided_matching = _colmap_matcher_command(matcher_key)

    matcher_cmd = ["colmap", colmap_matcher, "--database_path", db_path]
    if guided_matching:
        # The guided-matching option moved namespaces in COLMAP 4.x
        # (SiftMatching -> FeatureMatching); emit the namespace the installed
        # binary accepts (#856).
        guided_namespace = "FeatureMatching" if colmap_info.get("is_v4") else "SiftMatching"
        matcher_cmd.append(f"--{guided_namespace}.guided_matching=1")

    # Spatial matcher tuning: sane defaults for drone lawnmower surveys
    if colmap_matcher == "spatial_matcher":
        matcher_cmd += [
            "--SpatialMatching.ignore_z", "1",
            "--SpatialMatching.max_num_neighbors", "50",
            "--SpatialMatching.max_distance", "100",
        ]
    matcher_cmd += cpu_options(colmap_matcher)

    # Mapper selection: global vs incremental
    if mapper_key == "global" and features.get("global_mapper"):
        mapper_subcommand = "global_mapper"
    else:
        mapper_subcommand = "mapper"

    # Thread options live under the mapper's own namespace: GLOMAP uses
    # GlobalMapper.* in COLMAP 4.x and rejects the incremental Mapper.*
    # options when invoked as `global_mapper` (#856).
    mapper_thread_option = (
        "--GlobalMapper.num_threads"
        if mapper_subcommand == "global_mapper"
        else "--Mapper.num_threads"
    )
    mapper_cmd = [
        "colmap", mapper_subcommand,
        "--database_path", db_path,
        "--image_path", image_path,
        "--output_path", output_path,
        f"{mapper_thread_option}={cfg['colmap_threads']}",
    ]

    def model_converter_cmd() -> list[str]:
        """Build the model_converter command against the actual sub-model directory.

        COLMAP's mapper writes into a numbered sub-model dir (``sparse/0``, and
        ``sparse/1`` … when the reconstruction fragments), never into ``sparse``
        itself. Pointing the converter at ``sparse`` makes it fail with "rigs,
        cameras, frames, images, points3D files do not exist", which aborts every
        run at this step.

        Resolved lazily: ``steps`` is built before the mapper has run, so the
        sub-model directory does not exist yet at that point.
        """
        submodel = _pick_best_submodel(colmap_dir / "sparse")
        return ["colmap", "model_converter",
                "--input_path", str(submodel),
                "--output_path", str(submodel),
                "--output_type", "TXT"]

    steps = [
        (
            ["colmap", "feature_extractor",
             "--database_path", db_path,
             "--image_path", image_path,
             f"--SiftExtraction.max_num_features={cfg['sift_max_features']}",
             "--ImageReader.camera_model", camera_model,
             "--ImageReader.single_camera", single_camera,
             *cpu_options("feature_extractor"),
             *extraction_thread_options(Path(image_path), int(cfg["colmap_threads"]))],
            "feature extraction",
            8.0,
        ),
        (matcher_cmd, "feature matching", 20.0),
        (mapper_cmd, "bundle adjustment", 38.0),
        (model_converter_cmd, "model conversion", 40.0),
    ]

    for cmd, step_name, pct in steps:
        if cancel.is_set():
            return None
        if callable(cmd):
            cmd = cmd()
        progress_cb(step_name, pct)
        try:
            proc = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
            )
        except FileNotFoundError as exc:
            raise RuntimeError(
                "COLMAP executable not found: colmap. Install COLMAP and ensure it is on PATH "
                "before starting reconstruction."
            ) from exc
        if reconstruction_id is not None:
            with _running_subprocess_lock:
                _running_subprocess[reconstruction_id] = proc
        try:
            _, stderr = proc.communicate()
        finally:
            if reconstruction_id is not None:
                with _running_subprocess_lock:
                    _running_subprocess.pop(reconstruction_id, None)
        # A killed step surfaces as cancellation, not failure: cancel is set
        # before the process is terminated (see cancel_reconstruction).
        if cancel.is_set():
            return None
        if proc.returncode != 0:
            raise RuntimeError(_step_failure(step_name, proc.returncode, stderr))

    best_submodel = _pick_best_submodel(output_dir)
    images_txt = best_submodel / "images.txt"
    registered_count = _count_registered_images(images_txt) if images_txt.exists() else 0
    if registered_count == 0:
        raise RuntimeError(
            "Not enough feature matches — add more overlapping frames or reduce altitude"
        )

    progress_cb("colmap complete", 40.0)
    return registered_count


def _count_registered_images(images_txt: Path) -> int:
    """Count registered images by parsing COLMAP TXT format correctly.

    Each registered image has a header line (IMAGE_ID QW QX QY QZ TX TY TZ
    CAMERA_ID NAME) spanning at least 10 tokens. Images registered with zero
    2D points have an empty second line, which the old line-count//2 heuristic
    miscounts. Instead we count header lines whose first token is a valid int.
    """
    count = 0
    for line in images_txt.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) >= 10:
            try:
                int(parts[0])
                count += 1
            except ValueError:
                pass
    return count


def _registered_image_names(colmap_dir: Path) -> set[str]:
    """Return the workspace image names present in the best COLMAP sub-model."""
    images_txt = _pick_best_submodel(colmap_dir / "sparse") / "images.txt"
    if not images_txt.exists():
        return set()
    names: set[str] = set()
    for line in images_txt.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line or line.startswith("#") or line.startswith(" "):
            continue
        parts = line.split(maxsplit=9)  # a file name can have spaces
        if len(parts) >= 10:
            names.add(parts[9].strip())
    return names
