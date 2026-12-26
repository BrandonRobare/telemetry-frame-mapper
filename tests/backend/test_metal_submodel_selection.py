"""Selected-COLMAP-submodel view for the Metal trainer (#855).

msplat 1.1.4's COLMAP loader resolves ``sparse/0`` unconditionally; the
application selects the submodel with the most registered images everywhere
else. These tests prove the Metal adapter mirrors that shared policy by
loading through a temporary symlinked view of the selected model without ever
mutating the COLMAP workspace.
"""

from __future__ import annotations

import shutil
import struct
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import cv2
import numpy as np
import pytest

from backend.services.colmap_io import read_cameras_bin
from backend.services.ply_io import GaussianCloud, write_3dgs_ply
from backend.services.splat_backends.base import TrainerConfig


def _write_model(
    sparse: Path, number: int, count: int, size: tuple[int, int] = (640, 640)
) -> None:
    """Create one well-formed numbered BIN submodel with ``count`` images.

    One PINHOLE camera, ``count`` images without 2D points, one point without a
    track: the last record of each file ends in its 8-byte trailing count.
    """
    model_dir = sparse / str(number)
    model_dir.mkdir(parents=True, exist_ok=False)
    (model_dir / "cameras.bin").write_bytes(
        struct.pack("<QiiQQ4d", 1, 1, 1, *size, 520.0, 520.0, size[0] / 2 + 3, size[1] / 2 - 5)
    )
    images = bytearray(struct.pack("<Q", count))
    for image_id in range(1, count + 1):
        images += struct.pack("<idddddddi", image_id, 1.0, 0, 0, 0, 0, 0, 0, 1)
        images += f"frame-{image_id}.png".encode() + b"\0" + struct.pack("<Q", 0)
    (model_dir / "images.bin").write_bytes(images)
    (model_dir / "points3D.bin").write_bytes(
        struct.pack("<QQdddBBBdQ", 1, 1, 0.0, 0.0, 1.5, 80, 100, 180, 0.1, 0)
    )


def _valid_ply(path: Path, rows: int) -> None:
    """Persist a real, finite INRIA 3DGS PLY for the mock trainer's export."""
    rng = np.random.default_rng(42)
    cloud = GaussianCloud(
        means=rng.random((rows, 3)).astype(np.float32),
        sh0=rng.random((rows, 3)).astype(np.float32),
        shN=np.zeros((rows, 0, 3), dtype=np.float32),
        opacities=rng.random((rows,)).astype(np.float32),
        scales=np.zeros((rows, 3), dtype=np.float32),
        quats=np.tile(np.array([1.0, 0, 0, 0], dtype=np.float32), (rows, 1)),
    )
    write_3dgs_ply(path, cloud)


def _runtime(tmp_path: Path, *, rows: int = 3):
    dataset = SimpleNamespace(num_train=0)
    record: dict[str, object] = {"loaded_root": None, "cameras_resolve": None}
    runtime = SimpleNamespace(
        load_dataset=MagicMock(return_value=dataset),
        TrainingConfig=MagicMock(return_value="native-config"),
        sync=MagicMock(),
    )

    def load(path: str, **kwargs):
        record["loaded_root"] = Path(path)
        cameras = Path(path) / "cameras.bin"
        record["cameras_resolve"] = (
            cameras.resolve() if cameras.exists() else None
        )
        return dataset

    runtime.load_dataset.side_effect = load
    trainer = MagicMock()
    trainer.iteration = 0
    trainer.splat_count = rows
    state = {"steps": 0}

    def step():
        state["steps"] += 1
        trainer.iteration = state["steps"]
        trainer.splat_count = rows
        return SimpleNamespace(iteration=state["steps"], splat_count=rows, ms_per_step=1.0)

    trainer.step.side_effect = step
    trainer.export_ply.side_effect = lambda path: _valid_ply(Path(path), rows)
    trainer.save_checkpoint.side_effect = lambda path: Path(path).write_bytes(b"checkpoint")
    runtime.GaussianTrainer = MagicMock(return_value=trainer)
    return runtime, record


def _config() -> TrainerConfig:
    config = TrainerConfig(
        iterations=3,
        sh_degree=0,
        downscale_factor=2,
        max_gaussians=100,
        refine_start_iter=500,
        refine_stop_iter=2_000,
        refine_every=100,
        reset_every=3_000,
        eval_every=1_000,
        eval_views=4,
        ssim_lambda=0.2,
        init_opacity=0.1,
        sh_warmup_every=1_000,
    )
    config.refine_start_iter = 0
    config.refine_every = 1
    return config


def test_selected_model_view_points_cameras_at_selected_submodel(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 1)
    _write_model(colmap / "sparse", 1, 2)
    _write_model(colmap / "sparse", 5, 4)
    (colmap / "images").mkdir()

    view = metal_msplat._selected_model_view(colmap, 2)[0]
    try:
        assert view is not None
        cameras = (view / "cameras.bin").resolve()
        assert cameras == (colmap / "sparse" / "5" / "cameras.bin").resolve()
        images_bin = (view / "images.bin").resolve()
        assert images_bin == (colmap / "sparse" / "5" / "images.bin").resolve()
        assert (view / "images").resolve() == (colmap / "images").resolve()
        points = (view / "points3D.bin").resolve()
        assert points == (colmap / "sparse" / "5" / "points3D.bin").resolve()
    finally:
        if view is not None:
            shutil.rmtree(view)


def test_selected_model_view_none_without_real_models(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    assert metal_msplat._selected_model_view(tmp_path / "colmap", 2) == (None, 2)


def test_train_loads_selected_submodel_through_view_and_cleans_up(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 1)
    _write_model(colmap / "sparse", 5, 4)
    (colmap / "images").mkdir()
    runtime, record = _runtime(tmp_path)
    output = tmp_path / "out" / "splat.ply"

    result = metal_msplat._train(runtime, colmap, output, _config(), MagicMock(), threading.Event())

    loaded = record["loaded_root"]
    assert loaded is not None
    assert loaded.name.startswith("metal-colmap-view-")
    assert record["cameras_resolve"] == (colmap / "sparse" / "5" / "cameras.bin").resolve()
    # The temporary view was removed, and the workspace's sparse/0 was never
    # created, replaced, or shadowed.
    assert not loaded.exists()
    assert (colmap / "sparse" / "0").is_dir()
    assert not (colmap / "sparse" / "0").is_symlink()
    assert result["gaussian_count"] == 3


def test_train_without_fragmentation_loads_workspace_root_directly(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"  # no sparse dir at all — msplat fallback path
    runtime, record = _runtime(tmp_path)

    metal_msplat._train(
        runtime, colmap, tmp_path / "out" / "splat.ply", _config(), MagicMock(), threading.Event()
    )

    assert record["loaded_root"] == colmap


def test_train_with_selected_zero_still_uses_view_and_keeps_workspace_clean(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 4)
    _write_model(colmap / "sparse", 1, 1)
    (colmap / "images").mkdir()
    runtime, record = _runtime(tmp_path)

    metal_msplat._train(
        runtime, colmap, tmp_path / "out" / "splat.ply", _config(), MagicMock(), threading.Event()
    )

    loaded = record["loaded_root"]
    assert loaded is not None and loaded != colmap
    assert record["cameras_resolve"] == (colmap / "sparse" / "0" / "cameras.bin").resolve()
    assert not loaded.exists()


@pytest.mark.parametrize("filename", ["cameras.bin", "images.bin", "points3D.bin"])
def test_metal_rejects_truncated_final_binary_record(tmp_path: Path, filename: str) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 2)
    binary = colmap / "sparse" / "0" / filename
    payload = bytearray(binary.read_bytes())
    if filename == "cameras.bin":
        # Leave PINHOLE with only the three SIMPLE_PINHOLE parameters.
        del payload[-8:]
    elif filename == "images.bin":
        # Claim one final 2D observation but leave its 24-byte record incomplete.
        payload[-8:] = struct.pack("<Q", 1)
        payload += struct.pack("<ddQ", 1.0, 2.0, 3)[:-1]
    else:
        # Claim one final track element but leave its 8-byte record incomplete.
        payload[-8:] = struct.pack("<Q", 1)
        payload += struct.pack("<ii", 1, 0)[:-1]
    binary.write_bytes(payload)
    runtime, _ = _runtime(tmp_path)
    output = tmp_path / "out" / "splat.ply"

    with pytest.raises(RuntimeError, match=f"selected COLMAP model 0 requires binary {filename}"):
        metal_msplat._train(runtime, colmap, output, _config(), MagicMock(), threading.Event())
    runtime.load_dataset.assert_not_called()


@pytest.mark.parametrize("filename", ["cameras.bin", "images.bin", "points3D.bin"])
def test_metal_rejects_binary_model_without_records(tmp_path: Path, filename: str) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 2)
    (colmap / "sparse" / "0" / filename).write_bytes(struct.pack("<Q", 0))

    with pytest.raises(RuntimeError, match=f"requires binary {filename}"):
        metal_msplat._selected_model_view(colmap, 2)[0]


def test_selected_model_view_keeps_points3d_ply_fallback(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 2)
    model = colmap / "sparse" / "0"
    (model / "points3D.bin").unlink()
    (model / "points3D.ply").write_bytes(b"ply\n")

    view = metal_msplat._selected_model_view(colmap, 2)[0]
    try:
        assert view is not None
        assert (view / "points3D.ply").resolve() == (model / "points3D.ply").resolve()
    finally:
        if view is not None:
            shutil.rmtree(view)


# --- picture sizes ------------------------------------------------------------------------------
# msplat 1.1.4 leaves shared memory unwritten when a side is not a multiple of 16, or when a
# picture has fewer than 400 tiles of 16 x 16.


def _pictures(colmap: Path, size: tuple[int, int], count: int = 1) -> np.ndarray:
    """``count`` pictures of a smooth gradient, so that JPEG keeps every pixel nearly the same."""
    width, height = size
    across = np.linspace(0, 255, width)[None, :, None].repeat(height, 0)
    down = np.linspace(255, 0, height)[:, None, None].repeat(width, 1)
    picture = np.concatenate([across, down, (across + down) / 2], axis=2).astype(np.uint8)
    (colmap / "images").mkdir(parents=True)
    for number in range(1, count + 1):
        cv2.imwrite(str(colmap / "images" / f"frame-{number}.png"), picture)
    return picture


@pytest.mark.parametrize("downscale", [4, 2])
@pytest.mark.parametrize("size", [(3840, 2160), (1920, 1080), (4000, 3000), (1280, 720)])
def test_common_picture_sizes_become_safe_for_msplat(
    tmp_path: Path, size: tuple[int, int], downscale: int
) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 1, size)
    before = _pictures(colmap, size)

    view, used = metal_msplat._selected_model_view(colmap, downscale)
    try:
        (camera,) = read_cameras_bin(view / "cameras.bin").values()
        picture = cv2.imread(str(view / "images" / "frame-1.png"))
    finally:
        shutil.rmtree(view)

    assert picture.shape == (camera.height, camera.width, 3)
    assert 1 <= used <= downscale
    assert camera.width % (16 * used) == 0 and camera.height % (16 * used) == 0
    assert (camera.width // used // 16) * (camera.height // used // 16) >= 400
    # Less than one step is lost, and only at the right and bottom: every pixel that is left,
    # and the lens with it, is where it was.
    assert 0 <= size[0] - camera.width < 16 * used and 0 <= size[1] - camera.height < 16 * used
    (original,) = read_cameras_bin(colmap / "sparse" / "0" / "cameras.bin").values()
    np.testing.assert_array_equal(camera.params, original.params)
    np.testing.assert_array_equal(picture, before[: camera.height, : camera.width])


def test_the_downscale_drops_only_when_too_few_tiles_are_left(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    for name, size, expected in (("wide", (1920, 1080), 4), ("small", (1280, 720), 2)):
        colmap = tmp_path / name
        _write_model(colmap / "sparse", 0, 1, size)
        _pictures(colmap, size)
        view, used = metal_msplat._selected_model_view(colmap, 4)
        shutil.rmtree(view)
        assert used == expected


def test_training_is_told_the_downscale_that_was_used(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 1, (640, 360))
    _pictures(colmap, (640, 360))
    runtime, _ = _runtime(tmp_path)

    metal_msplat._train(
        runtime, colmap, tmp_path / "out" / "splat.ply", _config(), MagicMock(), threading.Event()
    )

    assert runtime.load_dataset.call_args.kwargs["downscale_factor"] == 1.0
    assert runtime.TrainingConfig.call_args.kwargs["downscale_factor"] == 1.0


def test_pictures_too_small_at_full_size_are_refused(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 1, (320, 240))
    _pictures(colmap, (320, 240))
    runtime, _ = _runtime(tmp_path)

    with pytest.raises(RuntimeError, match="too small.*320 × 240"):
        metal_msplat._train(
            runtime, colmap, tmp_path / "s.ply", _config(), MagicMock(), threading.Event()
        )
    runtime.load_dataset.assert_not_called()


def test_cropping_leaves_the_photos_and_the_colmap_folder_alone(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 2, (1000, 750))
    _pictures(colmap, (1000, 750), count=2)
    before = {p: p.read_bytes() for p in colmap.rglob("*") if p.is_file()}
    runtime, record = _runtime(tmp_path)

    metal_msplat._train(
        runtime, colmap, tmp_path / "out" / "splat.ply", _config(), MagicMock(), threading.Event()
    )

    assert {p: p.read_bytes() for p in colmap.rglob("*") if p.is_file()} == before
    assert not record["loaded_root"].exists()


@pytest.mark.parametrize("why", ["unreadable", "cancelled"])
def test_a_crop_that_stops_part_way_leaves_nothing(tmp_path: Path, monkeypatch, why: str) -> None:
    from backend.services.splat_backends import ReconstructionCancelled, metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 2, (1000, 750))
    _pictures(colmap, (1000, 750), count=2)
    cancel = threading.Event()
    if why == "unreadable":
        (colmap / "images" / "frame-2.png").write_bytes(b"not a picture")
    else:
        cancel.set()
    (tmp_path / "temp").mkdir()
    monkeypatch.setattr(metal_msplat.tempfile, "tempdir", str(tmp_path / "temp"))
    runtime, _ = _runtime(tmp_path)

    expected = RuntimeError if why == "unreadable" else ReconstructionCancelled
    with pytest.raises(expected, match="frame-2.png" if why == "unreadable" else "Cancelled"):
        metal_msplat._train(runtime, colmap, tmp_path / "s.ply", _config(), MagicMock(), cancel)

    assert list((tmp_path / "temp").iterdir()) == []


def test_a_photo_turned_by_its_exif_tag_is_cropped_as_colmap_saw_it(tmp_path: Path) -> None:
    from PIL import Image

    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 1, (1000, 750))
    before = _pictures(colmap, (1000, 750))
    exif = Image.Exif()
    exif[0x0112] = 6  # shown turned by 90 degrees
    path = colmap / "images" / "frame-1.png"
    Image.fromarray(before[..., ::-1]).save(path, exif=exif)

    view, _ = metal_msplat._selected_model_view(colmap, 2)
    try:
        picture = cv2.imread(str(view / "images" / "frame-1.png"))
    finally:
        shutil.rmtree(view)

    np.testing.assert_array_equal(picture, before[:736, :992])


def test_only_the_camera_that_needs_it_is_cropped(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 2, (1000, 750))
    before = _pictures(colmap, (1000, 750), count=2)
    cv2.imwrite(str(colmap / "images" / "frame-1.png"), before[:640, :640])
    model = colmap / "sparse" / "0"
    cameras = struct.pack("<Q", 2)
    for number, size in ((1, (640, 640)), (2, (1000, 750))):
        cameras += struct.pack("<iiQQ4d", number, 1, *size, 520.0, 520.0, 300.0, 310.0)
    (model / "cameras.bin").write_bytes(cameras)
    images = bytearray((model / "images.bin").read_bytes())
    images[-len(b"frame-2.png\0") - 12 : -len(b"frame-2.png\0") - 8] = struct.pack("<i", 2)
    (model / "images.bin").write_bytes(images)

    view, _ = metal_msplat._selected_model_view(colmap, 2)
    try:
        sizes = {n: (c.width, c.height) for n, c in read_cameras_bin(view / "cameras.bin").items()}
        assert sizes == {1: (640, 640), 2: (992, 736)}
        untouched = view / "images" / "frame-1.png"
        assert untouched.resolve() == (colmap / "images" / "frame-1.png").resolve()
        assert cv2.imread(str(view / "images" / "frame-2.png")).shape == (736, 992, 3)
    finally:
        shutil.rmtree(view)


def test_a_picture_name_cannot_write_outside_the_view(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    colmap = tmp_path / "colmap"
    _write_model(colmap / "sparse", 0, 1, (1000, 750))
    _pictures(colmap, (1000, 750))
    path = colmap / "sparse" / "0" / "images.bin"
    path.write_bytes(path.read_bytes().replace(b"frame-1.png", b"../../a.png"))

    with pytest.raises(RuntimeError, match="outside its folder"):
        metal_msplat._selected_model_view(colmap, 2)
