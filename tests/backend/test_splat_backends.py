from __future__ import annotations

import shutil
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest


def test_cuda_usability_requires_device_and_compiled_extension() -> None:
    from backend.services.splat_backends.cuda_gsplat import _probe_cuda_runtime

    available_cuda = SimpleNamespace(is_available=lambda: True)
    unavailable_cuda = SimpleNamespace(is_available=lambda: False)
    compiled = SimpleNamespace(_C=object())
    disabled = SimpleNamespace(_C=None)

    assert _probe_cuda_runtime(SimpleNamespace(cuda=available_cuda), compiled) is True
    assert _probe_cuda_runtime(SimpleNamespace(cuda=unavailable_cuda), compiled) is False
    assert _probe_cuda_runtime(SimpleNamespace(cuda=available_cuda), disabled) is False


def test_cuda_usability_probe_is_cached_and_fails_closed(monkeypatch) -> None:
    from backend.services.splat_backends import cuda_gsplat

    calls: list[None] = []
    runtime = (
        SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True)),
        SimpleNamespace(_C=object()),
    )

    def load_runtime():
        calls.append(None)
        return runtime

    monkeypatch.setattr(cuda_gsplat, "_load_cuda_runtime", load_runtime)
    cuda_gsplat.is_available.cache_clear()
    assert cuda_gsplat.is_available() is True
    assert cuda_gsplat.is_available() is True
    assert len(calls) == 1

    monkeypatch.setattr(cuda_gsplat, "_load_cuda_runtime", MagicMock(side_effect=ImportError))
    cuda_gsplat.is_available.cache_clear()
    assert cuda_gsplat.is_available() is False


def test_cuda_backend_delegates_the_complete_training_contract(monkeypatch, tmp_path: Path) -> None:
    from backend.services.splat_backends import cuda_gsplat
    from backend.services.splat_backends.base import TrainerConfig

    expected = {"gaussian_count": 7, "psnr": 21.5, "ssim": 0.8, "training_metrics": None}
    train = MagicMock(return_value=expected)
    monkeypatch.setattr(cuda_gsplat, "train_splats", train)
    config = TrainerConfig.from_preset({"iterations": 1000})
    progress = MagicMock()
    cancel = threading.Event()
    colmap_dir = tmp_path / "colmap"
    output_path = tmp_path / "splat.ply"

    result = cuda_gsplat.CUDA_GSPLAT_BACKEND.train(
        colmap_dir, output_path, config, progress, cancel
    )

    assert result == expected
    train.assert_called_once_with(colmap_dir, output_path, config, progress, cancel)

    # The picture of the scene is drawn after it is trained.
    draw = MagicMock(return_value=None)  # it could not be drawn
    monkeypatch.setattr(cuda_gsplat, "render_thumbnail", draw)
    picture = tmp_path / "splat_1.jpg"
    assert expected == cuda_gsplat.CUDA_GSPLAT_BACKEND.train(
        colmap_dir, output_path, config, progress, cancel, picture=picture
    )
    draw.assert_called_once_with(output_path, picture, colmap_dir)


def test_backend_protocol_has_only_training_boundary_responsibilities() -> None:
    from backend.services.splat_backends.base import SplatTrainerBackend

    public_methods = {name for name in vars(SplatTrainerBackend) if not name.startswith("_")}
    assert public_methods == {"is_available", "train"}


def test_training_backend_follows_detected_accelerator(monkeypatch) -> None:
    from backend.services import accelerator, splat_backends

    monkeypatch.setattr(
        splat_backends.accelerator,
        "detect",
        lambda: accelerator.Accelerator("metal", "mps"),
    )
    assert splat_backends.get_training_backend() is splat_backends.METAL_MSPLAT_BACKEND

    monkeypatch.setattr(
        splat_backends.accelerator,
        "detect",
        lambda: accelerator.Accelerator("cuda", "cuda"),
    )
    assert splat_backends.get_training_backend() is splat_backends.CUDA_GSPLAT_BACKEND


def test_training_backend_explicit_overrides_are_stable() -> None:
    from backend.services import splat_backends

    assert splat_backends.get_training_backend("metal") is splat_backends.METAL_MSPLAT_BACKEND
    assert splat_backends.get_training_backend("msplat") is splat_backends.METAL_MSPLAT_BACKEND
    assert splat_backends.get_training_backend("cuda") is splat_backends.CUDA_GSPLAT_BACKEND


def test_unknown_backend_override_is_rejected() -> None:
    from backend.services.splat_backends import get_training_backend

    with pytest.raises(ValueError, match="Unsupported splat trainer backend"):
        get_training_backend("opencl")


def test_reconstruction_delegates_the_complete_training_boundary(monkeypatch, tmp_path) -> None:
    from backend.services.reconstruction import pipeline as reconstruction

    expected = {"gaussian_count": 11, "psnr": 22.0, "ssim": 0.81, "training_metrics": []}
    backend = SimpleNamespace(is_available=lambda: True, train=MagicMock(return_value=expected))
    monkeypatch.setattr(reconstruction, "get_training_backend", lambda: backend)
    progress = MagicMock()
    cancel = threading.Event()
    colmap_dir = tmp_path / "colmap"
    output_path = tmp_path / "splat.ply"

    result = reconstruction._run_gsplat(
        colmap_dir,
        output_path,
        {"iterations": 1000, "max_gaussians": 1234},
        progress,
        cancel,
    )

    assert result == expected
    args = backend.train.call_args.args
    assert args[:2] == (colmap_dir, output_path)
    assert args[2].iterations == 1000
    assert args[2].max_gaussians == 1234
    assert args[4] is cancel
    args[3]("training", 50.0)
    progress.assert_called_once_with("training", 50.0)

    # #1209: training writes to the disk too
    monkeypatch.setattr(shutil, "disk_usage", lambda _: SimpleNamespace(free=0))
    with pytest.raises(RuntimeError, match="less than 2 GB"):
        args[3]("training", 51.0)


def test_reconstruction_rejects_unusable_backend_before_progress_or_training(
    monkeypatch, tmp_path
) -> None:
    from backend.services.reconstruction import pipeline as reconstruction

    backend = SimpleNamespace(is_available=lambda: False, train=MagicMock())
    monkeypatch.setattr(reconstruction, "get_training_backend", lambda: backend)
    progress = MagicMock()

    with pytest.raises(RuntimeError, match="no usable Gaussian-splat training backend"):
        reconstruction._run_gsplat(
            tmp_path / "colmap",
            tmp_path / "splat.ply",
            {"iterations": 1000},
            progress,
            threading.Event(),
        )

    backend.train.assert_not_called()
    progress.assert_not_called()


def test_thumbnail_returns_none_before_importing_unusable_renderer(monkeypatch, tmp_path) -> None:
    from backend.services import splat_backends, splat_trainer

    backend = SimpleNamespace(is_available=lambda: False)
    monkeypatch.setattr(splat_backends, "get_renderer_backend", lambda: backend)
    import_deps = MagicMock(side_effect=AssertionError("renderer dependencies must not import"))
    monkeypatch.setattr(splat_trainer, "_import_training_deps", import_deps)

    assert splat_trainer.render_thumbnail(
        tmp_path / "input.ply", tmp_path / "out.jpg", tmp_path
    ) is None
    import_deps.assert_not_called()


def test_flythrough_names_accelerator_and_browser_fallback_before_import(
    monkeypatch, tmp_path
) -> None:
    from backend.services import splat_backends, splat_trainer

    backend = SimpleNamespace(is_available=lambda: False)
    monkeypatch.setattr(splat_backends, "get_renderer_backend", lambda: backend)
    import_deps = MagicMock(side_effect=AssertionError("renderer dependencies must not import"))
    monkeypatch.setattr(splat_trainer, "_import_training_deps", import_deps)

    with pytest.raises(
        RuntimeError,
        match="no compatible CUDA accelerator.*Use browser recording",
    ):
        splat_trainer.render_flythrough(
            tmp_path / "input.ply",
            tmp_path / "out.mp4",
            [{"position": [0, 0, 0]}, {"position": [1, 1, 1]}],
            fps=30,
            width=1280,
            height=720,
        )

    import_deps.assert_not_called()


def test_renderer_protocol_is_narrow_and_backend_neutral() -> None:
    from backend.services.splat_backends.base import SplatRendererBackend

    public_methods = {name for name in vars(SplatRendererBackend) if not name.startswith("_")}
    assert public_methods == {"is_available", "rasterize"}


def test_cuda_renderer_preserves_flythrough_sh_degree_derivation(monkeypatch) -> None:
    from backend.services.splat_backends import cuda_gsplat

    rasterize = MagicMock(return_value="render")
    monkeypatch.setattr(cuda_gsplat, "_import_training_deps", lambda: ("torch", "gsplat"))
    monkeypatch.setattr(cuda_gsplat, "_rasterize_cloud", rasterize)

    result = cuda_gsplat.CUDA_GSPLAT_RENDERER_BACKEND.rasterize(
        "torch", "cloud", "view", 1280, 720, "cuda"
    )

    assert result == "render"
    assert rasterize.call_args.kwargs["sh_degree"] is None

    # A picture through a given lens goes the same way.
    cuda_gsplat.CUDA_GSPLAT_RENDERER_BACKEND.rasterize(
        "torch", "cloud", "view", 1600, 1200, "cuda", intrinsics="lens"
    )
    assert rasterize.call_args.kwargs["intrinsics"] == "lens"


def test_cuda_renderer_preserves_expected_depth_gsplat_contract(monkeypatch) -> None:
    from backend.services.splat_backends import cuda_gsplat

    tensor = MagicMock()
    tensor.float.return_value = tensor
    tensor.to.return_value = tensor
    depth = MagicMock()
    renders = MagicMock()
    renders.__getitem__.return_value = depth
    torch = MagicMock(float32="float32")
    torch.from_numpy.return_value = tensor
    torch.zeros.return_value = tensor
    torch.exp.return_value = tensor
    torch.sigmoid.return_value = tensor
    gsplat = MagicMock()
    gsplat.rasterization.return_value = (renders, None, None)
    monkeypatch.setattr(cuda_gsplat, "_import_training_deps", lambda: (torch, gsplat))
    cloud = SimpleNamespace(
        means=MagicMock(__len__=lambda _self: 1),
        quats="quats",
        scales="scales",
        opacities="opacities",
    )
    viewmat = MagicMock()
    intrinsics = MagicMock()

    result = cuda_gsplat.CUDA_GSPLAT_RENDERER_BACKEND.rasterize(
        torch,
        cloud,
        viewmat,
        640,
        480,
        "cpu",
        sh_degree=0,
        intrinsics=intrinsics,
        render_mode="ED",
        packed=True,
    )

    assert result is depth
    kwargs = gsplat.rasterization.call_args.kwargs
    assert kwargs["render_mode"] == "ED"
    assert kwargs["sh_degree"] == 0
    assert kwargs["packed"] is True
    assert kwargs["width"] == 640
    assert kwargs["height"] == 480


def test_thumbnail_render_failure_is_logged_and_returns_none(monkeypatch, tmp_path, caplog):
    from backend.services import splat_backends
    from backend.services.splat_backends import cuda_gsplat

    monkeypatch.setattr(
        splat_backends, "get_renderer_backend", lambda: SimpleNamespace(is_available=lambda: True)
    )
    monkeypatch.setattr(cuda_gsplat, "_import_training_deps", lambda: (MagicMock(), None))
    monkeypatch.setattr(
        cuda_gsplat.ply_io, "read_3dgs_ply", MagicMock(side_effect=RuntimeError("out of memory"))
    )

    monkeypatch.setattr(cuda_gsplat.colmap_io, "read_model", MagicMock())
    monkeypatch.setattr(cuda_gsplat, "scene_view", lambda _model: (np.eye(4), 1000.0))

    assert cuda_gsplat.render_thumbnail(tmp_path / "a.ply", tmp_path / "a.jpg", tmp_path) is None
    assert "out of memory" in caplog.text and "Traceback" in caplog.text
    assert not cuda_gsplat._GPU_LOCK.locked()


def test_thumbnail_is_taken_from_the_place_the_rule_names(monkeypatch, tmp_path):
    from PIL import Image

    from backend.services import splat_backends
    from backend.services.splat_backends import cuda_gsplat

    view = np.arange(16.0).reshape(4, 4)
    rendered = MagicMock()
    rendered.cpu().numpy.return_value = np.full((1200, 1600, 3), 0.5)
    rasterize = MagicMock(return_value=rendered)
    renderer = SimpleNamespace(is_available=lambda: True, rasterize=rasterize)
    monkeypatch.setattr(splat_backends, "get_renderer_backend", lambda: renderer)
    monkeypatch.setattr(cuda_gsplat, "_import_training_deps", lambda: (MagicMock(), None))
    monkeypatch.setattr(cuda_gsplat.accelerator, "device_str", lambda *_args, **_kwargs: "cuda")
    monkeypatch.setattr(cuda_gsplat.ply_io, "read_3dgs_ply", lambda _path: "cloud")
    monkeypatch.setattr(cuda_gsplat.colmap_io, "_pick_best_submodel", lambda sparse: sparse / "1")
    read = MagicMock(return_value="model")
    monkeypatch.setattr(cuda_gsplat.colmap_io, "read_model", read)
    monkeypatch.setattr(cuda_gsplat, "scene_view", lambda _model: (view, 1234.0))

    out = tmp_path / "thumbs" / "splat_1.jpg"
    assert cuda_gsplat.render_thumbnail(tmp_path / "a.ply", out, tmp_path) == out

    read.assert_called_once_with(tmp_path / "sparse" / "1")
    assert rasterize.call_args.args[1:] == ("cloud", view, 1600, 1200, "cuda")
    lens = rasterize.call_args.kwargs["intrinsics"]
    assert lens.tolist() == [[1234.0, 0.0, 800.0], [0.0, 1234.0, 600.0], [0.0, 0.0, 1.0]]
    with Image.open(out) as drawn:
        assert (drawn.size, drawn.format) == ((1600, 1200), "JPEG")


@pytest.mark.parametrize("background", [None, (0.6, 0.0, 0.4)])
def test_cuda_background_is_blended_here_and_never_given_to_gsplat(background) -> None:
    """gsplat 1.5.3 rejects ``backgrounds`` for packed renders."""
    from backend.services.splat_backends import cuda_gsplat

    colors = np.array([[[[0.0, 0.0, 0.0], [0.1, 0.2, 0.3], [0.5, 0.5, 0.5]]]])
    alphas = np.array([[[[0.0], [0.5], [1.0]]]])
    gsplat = MagicMock()
    gsplat.rasterization.return_value = (colors, alphas, "info")
    torch = SimpleNamespace(tensor=lambda values, **_kwargs: np.array(values), float32=None)

    image, info = cuda_gsplat._rasterize_packed(torch, gsplat, background, "cuda", width=3)

    assert info == "info"
    gsplat.rasterization.assert_called_once_with(width=3, packed=True)
    expected = [[0.6, 0.0, 0.4], [0.4, 0.2, 0.5], [0.5, 0.5, 0.5]] if background else colors[0, 0]
    np.testing.assert_allclose(image, [expected])


def test_cloud_renderer_puts_the_background_behind_the_cloud() -> None:
    from backend.services.splat_backends import cuda_gsplat

    class Image(np.ndarray):
        clamp = np.ndarray.clip

    render = np.full((1, 1, 2, 3), 0.2).view(Image)
    gsplat = MagicMock()
    gsplat.rasterization.return_value = (render, np.zeros((1, 1, 2, 1)), None)
    torch = MagicMock()
    torch.tensor.side_effect = lambda values, **_kwargs: np.array(values)
    cloud = SimpleNamespace(
        means=np.zeros((1, 3)),
        quats=np.zeros((1, 4)),
        scales=np.zeros((1, 3)),
        opacities=np.zeros(1),
        sh0=np.zeros((1, 3)),
        shN=np.zeros((1, 0, 3)),
    )

    image = cuda_gsplat._rasterize_cloud(
        torch, gsplat, cloud, np.eye(4), 2, 1, "cuda", background_color=(0.6, 0.0, 0.9)
    )

    np.testing.assert_allclose(image, [[[0.8, 0.2, 1.0]] * 2])  # 0.2 + 0.9 is clamped to 1
    assert "backgrounds" not in gsplat.rasterization.call_args.kwargs
