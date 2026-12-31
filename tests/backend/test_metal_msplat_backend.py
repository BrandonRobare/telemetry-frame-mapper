from __future__ import annotations

import json
import struct
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest
from PIL import Image

from backend.services.colmap_io import ColmapModel, camera_center, read_cameras_bin, read_model
from backend.services.ply_io import GaussianCloud, write_3dgs_ply
from backend.services.splat_backends.base import TrainerConfig, TrainerUnavailableError
from backend.services.splat_backends.scene_view import HEIGHT, WIDTH, scene_view
from backend.services.tesla.scene_input import _quaternion


def _valid_ply(path: Path, rows: int) -> None:
    """Write a real, finite INRIA 3DGS PLY so validated harness exports parse."""
    rng = np.random.default_rng(7)
    cloud = GaussianCloud(
        means=rng.random((rows, 3)).astype(np.float32),
        sh0=rng.random((rows, 3)).astype(np.float32),
        shN=np.zeros((rows, 0, 3), dtype=np.float32),
        opacities=rng.random((rows,)).astype(np.float32),
        scales=np.zeros((rows, 3), dtype=np.float32),
        quats=np.tile(np.array([1.0, 0, 0, 0], dtype=np.float32), (rows, 1)),
    )
    write_3dgs_ply(path, cloud)


def _config(*, iterations: int = 3, max_gaussians: int = 100) -> TrainerConfig:
    return TrainerConfig(
        iterations=iterations,
        sh_degree=2,
        downscale_factor=2,
        max_gaussians=max_gaussians,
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


def _runtime(tmp_path: Path, counts: list[int], *, start_iteration: int = 0):
    dataset = SimpleNamespace(num_train=0)
    runtime = SimpleNamespace(
        load_dataset=MagicMock(return_value=dataset),
        TrainingConfig=MagicMock(return_value="native-config"),
        sync=MagicMock(),
    )
    trainer = MagicMock()
    trainer.iteration = start_iteration
    trainer.splat_count = counts[0]
    state = {"index": 0}

    def step():
        state["index"] += 1
        trainer.iteration = start_iteration + state["index"]
        trainer.splat_count = counts[min(state["index"], len(counts) - 1)]
        return SimpleNamespace(
            iteration=trainer.iteration,
            splat_count=trainer.splat_count,
            ms_per_step=1.0,
        )

    trainer.step.side_effect = step
    trainer.export_ply.side_effect = lambda path: _valid_ply(Path(path), int(trainer.splat_count))
    trainer.save_checkpoint.side_effect = lambda path: Path(path).write_bytes(b"checkpoint")
    runtime.GaussianTrainer = MagicMock(return_value=trainer)
    return runtime, trainer


def test_metal_probe_is_cached_and_fails_closed(monkeypatch) -> None:
    from backend.services.splat_backends import metal_msplat

    runtime = SimpleNamespace(
        GaussianTrainer=MagicMock(),
        TrainingConfig=MagicMock(),
        load_dataset=MagicMock(),
        sync=MagicMock(),
    )
    load = MagicMock(return_value=runtime)
    monkeypatch.setattr(metal_msplat, "_load_msplat", load)
    monkeypatch.setattr(metal_msplat, "_platform_supported", lambda: True)
    metal_msplat.is_available.cache_clear()

    assert metal_msplat.is_available() is True
    assert metal_msplat.is_available() is True
    load.assert_called_once_with()

    monkeypatch.setattr(metal_msplat, "_load_msplat", MagicMock(side_effect=ImportError))
    metal_msplat.is_available.cache_clear()
    assert metal_msplat.is_available() is False
    metal_msplat.is_available.cache_clear()


def test_metal_training_maps_config_steps_syncs_and_exports(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    runtime, trainer = _runtime(tmp_path, [8, 9, 10, 11])
    progress = MagicMock()
    output = tmp_path / "out" / "splat.ply"

    result = metal_msplat._train(
        runtime,
        tmp_path / "colmap",
        output,
        _config(),
        progress,
        threading.Event(),
    )

    runtime.load_dataset.assert_called_once_with(
        str(tmp_path / "colmap"), downscale_factor=2.0, eval_mode=False
    )
    kwargs = runtime.TrainingConfig.call_args.kwargs
    assert kwargs == {
        "iterations": 3,
        "sh_degree": 2,
        "sh_degree_interval": 1_000,
        "ssim_weight": 0.2,
        "num_downscales": 0,
        "refine_every": 100,
        "warmup_length": 500,
        "reset_alpha_every": 30,
        "densify_grad_thresh": 0.0002,
        "stop_screen_size_at": 2_000,
        "downscale_factor": 2.0,
        "keep_crs": True,
        "output": str(output.parent),
        "save_every": -1,
        "bg_color": [0.0, 0.0, 0.0],
    }
    assert trainer.step.call_count == 3
    assert runtime.sync.call_count >= 4
    trainer.export_ply.assert_called_once_with(str(output))
    assert output.exists()
    assert result == {
        "gaussian_count": 11,
        "psnr": None,
        "ssim": None,
        "training_metrics": None,
    }
    assert progress.call_args_list[-1].args == ("exporting splat PLY", 99.0)


def test_metal_benchmark_split_and_black_background_are_explicit(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    runtime, _trainer = _runtime(tmp_path, [8, 9, 10, 11])
    config = _config()
    config.benchmark_heldout_split = True
    config.benchmark_test_every = 8
    config.background_color = (0.0, 0.0, 0.0)

    metal_msplat._train(
        runtime, tmp_path / "colmap", tmp_path / "splat.ply", config, MagicMock(), threading.Event()
    )

    runtime.load_dataset.assert_called_once_with(
        str(tmp_path / "colmap"), downscale_factor=2.0, eval_mode=True, test_every=8
    )
    assert runtime.TrainingConfig.call_args.kwargs["bg_color"] == [0.0, 0.0, 0.0]
    assert runtime.TrainingConfig.call_args.kwargs["keep_crs"] is True


def test_metal_training_freezes_densification_and_completes_at_gaussian_cap(
    tmp_path: Path,
) -> None:
    from backend.services.splat_backends import metal_msplat

    runtime, adaptive = _runtime(tmp_path, [20, 40])
    _unused, frozen = _runtime(tmp_path, [40] * 8, start_iteration=1)
    runtime.GaussianTrainer.side_effect = [adaptive, frozen]
    progress = MagicMock()
    config = _config(iterations=8, max_gaussians=100)
    config.refine_start_iter = 0
    config.refine_every = 1
    config.reset_every = 10
    output = tmp_path / "splat.ply"
    result = metal_msplat._train(
        runtime,
        tmp_path / "colmap",
        output,
        config,
        progress,
        threading.Event(),
    )

    assert adaptive.step.call_count == 1
    assert frozen.step.call_count == 7
    assert frozen.load_checkpoint.called
    assert runtime.TrainingConfig.call_count == 2
    frozen_kwargs = runtime.TrainingConfig.call_args_list[1].kwargs
    assert frozen_kwargs["warmup_length"] == config.iterations + 1
    assert frozen_kwargs["densify_grad_thresh"] == float("inf")
    assert frozen_kwargs["keep_crs"] is True
    assert not output.with_suffix(".ply.cap-freeze.msplat").exists()
    assert result["gaussian_count"] == 40
    assert any("densification frozen" in call.args[0] for call in progress.call_args_list)


def test_metal_training_rejects_initial_cloud_above_cap(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    runtime, trainer = _runtime(tmp_path, [101])
    trainer = runtime.GaussianTrainer.return_value
    with pytest.raises(RuntimeError, match="initialized 101 Gaussians.*cap of 100"):
        metal_msplat._train(
            runtime,
            tmp_path / "colmap",
            tmp_path / "splat.ply",
            _config(max_gaussians=100),
            MagicMock(),
            threading.Event(),
        )
    trainer.step.assert_not_called()


class _CancelAfterOneStep:
    def __init__(self) -> None:
        self.calls = 0

    def is_set(self) -> bool:
        self.calls += 1
        return self.calls > 1


def test_metal_cancellation_exports_viewable_ply_and_native_checkpoint(tmp_path: Path) -> None:
    from backend.services.splat_backends import ReconstructionCancelled, metal_msplat

    runtime, trainer = _runtime(tmp_path, [8, 9, 10])
    output = tmp_path / "splat.ply"

    with pytest.raises(ReconstructionCancelled, match="Cancelled by user"):
        metal_msplat._train(
            runtime,
            tmp_path / "colmap",
            output,
            _config(),
            MagicMock(),
            _CancelAfterOneStep(),  # type: ignore[arg-type]
        )

    checkpoint = output.with_suffix(".ply.checkpoint.msplat")
    sidecar = output.with_suffix(".ply.checkpoint.json")
    trainer.save_checkpoint.assert_called_once_with(str(checkpoint))
    trainer.export_ply.assert_called_once_with(str(output))
    assert output.exists() and checkpoint.exists() and sidecar.exists()
    metadata = json.loads(sidecar.read_text(encoding="utf-8"))
    assert metadata == {
        "reason": "cancelled_by_user",
        "completed_iterations": 1,
        "gaussian_count": 9,
        "native_checkpoint": checkpoint.name,
    }
    assert runtime.sync.called


def test_metal_backend_uses_shared_gpu_lock_and_full_contract(monkeypatch, tmp_path: Path) -> None:
    from backend.services.splat_backends import cuda_gsplat, metal_msplat

    runtime = object()
    expected = {"gaussian_count": 7, "psnr": None, "ssim": None, "training_metrics": None}
    train = MagicMock(return_value=expected)
    monkeypatch.setattr(metal_msplat, "_load_msplat", lambda: runtime)
    monkeypatch.setattr(metal_msplat, "_train", train)
    config = _config()
    progress = MagicMock()
    cancel = threading.Event()

    result = metal_msplat.METAL_MSPLAT_BACKEND.train(
        tmp_path / "colmap", tmp_path / "splat.ply", config, progress, cancel
    )

    assert metal_msplat._GPU_LOCK is cuda_gsplat._GPU_LOCK
    assert result == expected
    train.assert_called_once_with(
        runtime, tmp_path / "colmap", tmp_path / "splat.ply", config, progress, cancel, None, None
    )


def test_metal_hands_over_the_trainer_once_its_export_is_known_to_be_good(tmp_path: Path) -> None:
    from backend.services.splat_backends.metal_msplat import _train

    runtime, trainer = _runtime(tmp_path, [2, 3, 4, 5])
    output, given = tmp_path / "splat.ply", []

    def finished(handed) -> None:
        given.append((handed, output.is_file()))

    args = runtime, tmp_path, output, _config(), MagicMock(), threading.Event()
    _train(*args, finished)
    assert given == [(trainer, True)]

    trainer.iteration = 0
    trainer.export_ply.side_effect = lambda path: _valid_ply(Path(path), 1)
    with pytest.raises(RuntimeError, match="invalid splat PLY"):
        _train(*args, finished)
    assert len(given) == 1


def _circle_model(folder: Path) -> ColmapModel:
    """Six photos around a spot, on disk and as read back."""
    cos, sin = np.cos(np.pi / 3), np.sin(np.pi / 3)
    turn, step = np.eye(3), np.array([[cos, 0, sin], [0, 1, 0], [-sin, 0, cos]])
    images = struct.pack("<Q", 6)
    for number in range(1, 7):
        # Camera at 5 units from the middle, looking at it.
        images += struct.pack("<I7dI", number, *_quaternion(turn), 0.0, 0.0, 5.0, 1)
        images += f"{number}.jpg".encode() + b"\0" + struct.pack("<Q", 0)
        turn = turn @ step
    points = np.random.default_rng(4).uniform(-1, 1, (40, 3))
    sparse = folder / "sparse" / "0"
    sparse.mkdir(parents=True)
    (sparse / "images.bin").write_bytes(images)
    (sparse / "cameras.bin").write_bytes(
        struct.pack("<QiiQQ4d", 1, 1, 1, 3200, 1600, 2000.0, 2000.0, 1600.0, 800.0)
    )
    (sparse / "points3D.bin").write_bytes(
        struct.pack("<Q", len(points))
        + b"".join(struct.pack("<Q3d3BdQ", i, *p, 9, 9, 9, 0.1, 0) for i, p in enumerate(points))
    )
    return read_model(sparse)


def _drawing_runtime(tmp_path: Path, model: ColmapModel):
    """msplat as it draws: photos moved and scaled on loading, and a second trainer."""
    runtime, trainer = _runtime(tmp_path, [2, 3, 4, 5])
    poses = np.tile(np.eye(4), (6, 1, 1))
    poses[:, :3, 3] = 0.25 * np.array([camera_center(i) for i in model.images]) + (1, 2, 3)
    photos = SimpleNamespace(num_train=6, camera_pose=lambda index: poses[index])
    second = MagicMock()
    second.render_from_pose.return_value = np.full((HEIGHT, WIDTH, 3), 0.5, np.float32)
    loaded = []

    def load(folder, **_options):
        loaded.append(folder)
        if len(loaded) == 1:
            return photos
        (camera,) = read_cameras_bin(Path(folder) / "cameras.bin").values()
        return camera

    runtime.load_dataset.side_effect = load
    runtime.GaussianTrainer.side_effect = [trainer, second]
    return runtime, trainer, second


def test_metal_draws_the_finished_scene(tmp_path: Path) -> None:
    from backend.services.splat_backends.metal_msplat import _train

    model = _circle_model(tmp_path)
    runtime, trainer, second = _drawing_runtime(tmp_path, model)
    output, picture = tmp_path / "splat.ply", tmp_path / "thumbs" / "splat_1.jpg"

    result = _train(
        runtime, tmp_path, output, _config(), MagicMock(), threading.Event(), picture=picture
    )

    assert result["gaussian_count"] == 5
    with Image.open(picture) as drawn:
        assert (drawn.size, drawn.format) == ((WIDTH, HEIGHT), "JPEG")
        assert drawn.getpixel((800, 600)) == pytest.approx((128, 128, 128), abs=2)
    # The second trainer sees through the lens of the rule, at the picture's size and undivided.
    view, focal = scene_view(model)
    camera, _settings = runtime.GaussianTrainer.call_args.args
    assert (camera.width, camera.height, camera.params[0]) == (WIDTH, HEIGHT, focal)
    assert runtime.TrainingConfig.call_args.kwargs["downscale_factor"] == 1
    assert runtime.TrainingConfig.call_args.kwargs["sh_degree"] == 2
    # It stands where the rule says, moved and scaled as msplat did with the photos.
    pose, camera_index = second.render_from_pose.call_args.args
    eye = -view[:3, :3].T @ view[:3, 3]
    np.testing.assert_allclose(pose[:3, 3], 0.25 * eye + (1, 2, 3), atol=1e-5)
    np.testing.assert_allclose(pose[:3, 0], view[0, :3], atol=1e-6)
    np.testing.assert_allclose(pose[:3, 1], -view[1, :3], atol=1e-6)
    np.testing.assert_allclose(pose[:3, 2], -view[2, :3], atol=1e-6)
    assert (pose.dtype, camera_index) == (np.float32, 0)
    # The scene went over in a file that is gone again.
    saved = trainer.save_checkpoint.call_args.args[0]
    second.load_checkpoint.assert_called_once_with(saved)
    assert not Path(saved).exists()


@pytest.mark.parametrize("fault", ["save", "load", "draw", "photos"])
def test_metal_training_succeeds_when_its_picture_fails(tmp_path: Path, caplog, fault) -> None:
    from backend.services.splat_backends.metal_msplat import _train

    runtime, trainer, second = _drawing_runtime(tmp_path, _circle_model(tmp_path))
    broken = RuntimeError("no memory for a picture")
    if fault == "save":
        trainer.save_checkpoint.side_effect = broken
    elif fault == "load":
        second.load_checkpoint.side_effect = broken
    elif fault == "draw":
        second.render_from_pose.side_effect = broken
    else:
        runtime.load_dataset.side_effect = lambda *_a, **_k: SimpleNamespace(
            num_train=5, camera_pose=lambda _index: np.eye(4)
        )
    output, picture = tmp_path / "splat.ply", tmp_path / "splat_1.jpg"

    result = _train(
        runtime, tmp_path, output, _config(), MagicMock(), threading.Event(), picture=picture
    )

    assert result["gaussian_count"] == 5 and output.is_file()
    assert not picture.exists()
    assert not list(tmp_path.glob("*.msplat"))
    assert "Could not draw a picture of the scene" in caplog.text


def test_metal_backend_missing_dependency_degrades_to_colmap_only(
    monkeypatch, tmp_path: Path
) -> None:
    from backend.services.splat_backends import metal_msplat

    monkeypatch.setattr(metal_msplat, "_load_msplat", MagicMock(side_effect=ImportError))
    with pytest.raises(TrainerUnavailableError, match="msplat.*COLMAP sparse cloud only"):
        metal_msplat.METAL_MSPLAT_BACKEND.train(
            tmp_path / "colmap",
            tmp_path / "splat.ply",
            _config(),
            MagicMock(),
            threading.Event(),
        )


# ---------------------------------------------------------------------------
# Exported-PLY validity gate (#851/#849)
# ---------------------------------------------------------------------------


def _cloud(**overrides) -> GaussianCloud:
    rng = np.random.default_rng(11)
    rows = overrides.pop("rows", 5)
    cloud = GaussianCloud(
        means=rng.random((rows, 3)).astype(np.float32),
        sh0=rng.random((rows, 3)).astype(np.float32),
        shN=np.zeros((rows, 0, 3), dtype=np.float32),
        opacities=rng.random((rows,)).astype(np.float32),
        scales=np.zeros((rows, 3), dtype=np.float32),
        quats=np.tile(np.array([1.0, 0, 0, 0], dtype=np.float32), (rows, 1)),
    )
    for name, value in overrides.items():
        setattr(cloud, name, value)
    return cloud


def _corrupt_ply(path: Path, **overrides) -> None:
    write_3dgs_ply(path, _cloud(**overrides))


def test_validate_exported_ply_accepts_finite_cloud(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    path = tmp_path / "splat.ply"
    _valid_ply(path, rows=5)
    assert metal_msplat.validate_exported_ply(path, expected_count=5) == 5
    assert metal_msplat.validate_exported_ply(path, expected_count=None) == 5


def test_validate_exported_ply_rejects_non_finite_means(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    path = tmp_path / "splat.ply"
    rng = np.random.default_rng(2)
    means = rng.random((5, 3)).astype(np.float32)
    means[3][1] = np.nan
    _corrupt_ply(path, means=means)

    with pytest.raises(RuntimeError, match="means=1"):
        metal_msplat.validate_exported_ply(path, expected_count=5)


def test_validate_exported_ply_rejects_infinite_scales(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    path = tmp_path / "splat.ply"
    scales = np.zeros((5, 3), dtype=np.float32)
    scales[0][0] = np.inf
    _corrupt_ply(path, scales=scales)

    with pytest.raises(RuntimeError, match="scales=1"):
        metal_msplat.validate_exported_ply(path, expected_count=5)


def test_validate_exported_ply_rejects_overflowing_exponentiated_scales(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    path = tmp_path / "splat.ply"
    scales = np.zeros((5, 3), dtype=np.float32)
    scales[2][2] = 100.0  # finite value, but exp(100) overflows float32/float64 output
    _corrupt_ply(path, scales=scales)

    with pytest.raises(RuntimeError, match="exponentiated_scales=1"):
        metal_msplat.validate_exported_ply(path, expected_count=5)


def test_validate_exported_ply_rejects_zero_norm_quaternions(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    path = tmp_path / "splat.ply"
    quats = np.tile(np.array([1.0, 0, 0, 0], dtype=np.float32), (5, 1))
    quats[4] = [0.0, 0.0, 0.0, 0.0]
    _corrupt_ply(path, quats=quats)

    with pytest.raises(RuntimeError, match="zero_norm_quaternions=1"):
        metal_msplat.validate_exported_ply(path, expected_count=5)


@pytest.mark.parametrize(
    "magnitude, diagnostic",
    [
        (1e-30, "zero_norm_quaternions=1"),  # squared float32 underflows to 0
        (1e30, "non_finite_quaternion_norms=1"),  # squared float32 overflows to inf
    ],
)
def test_metal_rejects_quaternion_unusable_by_float32_splat_normalization(
    tmp_path: Path, magnitude: float, diagnostic: str
) -> None:
    from backend.services.splat_backends import metal_msplat

    path = tmp_path / "splat.ply"
    quats = np.tile(np.array([1.0, 0, 0, 0], dtype=np.float32), (5, 1))
    quats[2] = [magnitude, 0.0, 0.0, 0.0]  # finite, but write_splat cannot normalise it
    _corrupt_ply(path, quats=quats)

    with pytest.raises(RuntimeError, match=diagnostic):
        metal_msplat.validate_exported_ply(path, expected_count=5)


def test_validate_exported_ply_rejects_count_mismatch(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    path = tmp_path / "splat.ply"
    _valid_ply(path, rows=5)
    with pytest.raises(RuntimeError, match="count=5 expected=6"):
        metal_msplat.validate_exported_ply(path, expected_count=6)


def test_train_fails_closed_when_export_contains_non_finite_rows(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    runtime, trainer = _runtime(tmp_path, [4])
    rng = np.random.default_rng(3)
    means = rng.random((4, 3)).astype(np.float32)
    means[1][0] = np.inf

    def bad_export(path: str) -> None:
        _corrupt_ply(Path(path), rows=4, means=means)

    trainer.export_ply.side_effect = bad_export
    output = tmp_path / "out" / "splat.ply"

    with pytest.raises(RuntimeError, match="means=1"):
        metal_msplat._train(
            runtime, tmp_path / "colmap", output, _config(), MagicMock(), threading.Event()
        )
    # The invalid artifact is retained for diagnostics, never silently dropped.
    assert output.exists()


def test_train_fails_closed_on_serialized_count_mismatch(tmp_path: Path) -> None:
    from backend.services.splat_backends import metal_msplat

    runtime, trainer = _runtime(tmp_path, [4])
    trainer.export_ply.side_effect = lambda path: _valid_ply(Path(path), rows=3)
    output = tmp_path / "out" / "splat.ply"

    with pytest.raises(RuntimeError, match="count=3 expected=4"):
        metal_msplat._train(
            runtime, tmp_path / "colmap", output, _config(), MagicMock(), threading.Event()
        )
