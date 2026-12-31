from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np
import pytest

from backend.services import splat_trainer
from backend.services.splat_backends import TrainerUnavailableError, cuda_gsplat
from backend.services.splat_trainer import TrainerConfig, smoothstep


def _noop_progress(step: str, pct: float) -> None:
    pass


# Setting a sys.modules entry to None makes `import <name>` raise ImportError, so
# these tests simulate a torch-less environment deterministically — they must pass
# both in CI (no torch installed) and on the GPU dev machine (torch installed).
_NO_GPU_STACK = {"torch": None, "gsplat": None}


@pytest.mark.integration
def test_module_imports_without_torch():
    # Clean-room subprocess: with the GPU stack blocked before anything else
    # imports, the module must still import — proving its top level never pulls
    # in torch/gsplat. (An in-process importlib.reload would re-create the
    # module's classes and break `except ReconstructionCancelled` identity in
    # reconstruction.py for every test that runs afterwards.)
    code = (
        "import sys; sys.modules['torch'] = None; sys.modules['gsplat'] = None; "
        "import backend.services.splat_trainer as m; "
        "assert all(hasattr(m, n) for n in ('train_splats', 'render_thumbnail', "
        "'render_flythrough', 'TrainerConfig')); "
        "assert issubclass(m.ReconstructionCancelled, RuntimeError)"
    )
    subprocess.run(
        [sys.executable, "-c", code], check=True, cwd=Path(__file__).parents[2]
    )


def test_train_splats_without_torch_raises_colmap_only_guidance(tmp_path: Path):
    config = TrainerConfig.from_preset({"iterations": 1000})
    with (
        patch.dict(sys.modules, _NO_GPU_STACK),
        pytest.raises(TrainerUnavailableError, match="COLMAP sparse cloud only"),
    ):
        splat_trainer.train_splats(
            tmp_path, tmp_path / "splat.ply", config, _noop_progress, threading.Event()
        )


def test_render_thumbnail_without_torch_returns_none(tmp_path: Path):
    with patch.dict(sys.modules, _NO_GPU_STACK):
        result = splat_trainer.render_thumbnail(
            tmp_path / "splat.ply", tmp_path / "thumb.jpg", tmp_path
        )
    assert result is None


def test_render_flythrough_without_torch_mentions_browser_recording(tmp_path: Path):
    keyframes = [
        {"position": [0.0, 0.0, 0.0], "target": [0.0, 0.0, 1.0], "duration_s": 1.0},
        {"position": [1.0, 0.0, 0.0], "target": [1.0, 0.0, 1.0], "duration_s": 1.0},
    ]
    with (
        patch.dict(sys.modules, _NO_GPU_STACK),
        pytest.raises(
            RuntimeError,
            match="no compatible CUDA accelerator.*Use browser recording",
        ),
    ):
        splat_trainer.render_flythrough(
            tmp_path / "splat.ply", tmp_path / "out.mp4", keyframes,
            fps=30, width=1280, height=720,
        )


def test_render_flythrough_without_ffmpeg_raises_install_guidance(tmp_path: Path):
    keyframes = [
        {"position": [0.0, 0.0, 0.0], "target": [0.0, 0.0, 1.0], "duration_s": 1.0},
        {"position": [1.0, 0.0, 0.0], "target": [1.0, 0.0, 1.0], "duration_s": 1.0},
    ]
    with (
        patch.dict(sys.modules, {"torch": MagicMock(), "gsplat": MagicMock()}),
        patch("backend.services.splat_backends.cuda_gsplat.is_available", return_value=True),
        patch("backend.services.splat_trainer.shutil.which", return_value=None),
        pytest.raises(RuntimeError, match="ffmpeg.*browser recording"),
    ):
        splat_trainer.render_flythrough(
            tmp_path / "splat.ply", tmp_path / "out.mp4", keyframes,
            fps=30, width=1280, height=720,
        )


def test_trainer_config_from_preset_quick_and_full_defaults():
    quick = TrainerConfig.from_preset({"iterations": 1000})
    assert quick.iterations == 1000
    assert quick.sh_degree == 1
    assert quick.downscale_factor == 4
    assert quick.max_gaussians == 350_000
    assert (quick.refine_start_iter, quick.refine_stop_iter, quick.refine_every) == (
        300, 800, 100,
    )
    assert quick.reset_every > quick.iterations  # opacity reset disabled on quick
    assert (quick.eval_every, quick.eval_views) == (250, 4)
    assert quick.sh_warmup_every == 500
    assert quick.ssim_lambda == 0.2
    assert quick.init_opacity == 0.1

    full = TrainerConfig.from_preset({"iterations": 30000})
    assert full.iterations == 30000
    assert full.sh_degree == 2
    assert full.downscale_factor == 2
    assert full.max_gaussians == 1_000_000
    assert (full.refine_start_iter, full.refine_stop_iter, full.refine_every) == (
        500, 15_000, 100,
    )
    assert full.reset_every == 3000
    assert (full.eval_every, full.eval_views) == (1000, 4)
    assert full.sh_warmup_every == 1000

    # Per-preset overrides in config.yaml win over profile defaults.
    overridden = TrainerConfig.from_preset({"iterations": 1000, "max_gaussians": 123})
    assert overridden.max_gaussians == 123


def test_smoothstep_keyframe_interpolation_endpoints():
    assert smoothstep(0.0) == 0.0
    assert smoothstep(1.0) == 1.0
    assert smoothstep(0.5) == 0.5
    # Must mirror frontend/src/features/splat/smoothstep.ts exactly.
    for t in (0.1, 0.25, 0.6, 0.9):
        assert smoothstep(t) == pytest.approx(t * t * (3 - 2 * t), abs=1e-12)
    assert smoothstep(0.1) < 0.1
    assert smoothstep(0.9) > 0.9


def test_training_pct_maps_into_rebalanced_window():
    # COLMAP now owns 0-40%, so training's window starts at 40.0 and ends at 99.0
    # (leaving headroom at the end for LOD/thumbnail generation).
    from backend.services.splat_trainer import _training_pct

    assert splat_trainer._PROGRESS_START == 40.0
    assert splat_trainer._PROGRESS_END == 99.0
    assert _training_pct(0, 1000) == pytest.approx(40.0)
    assert _training_pct(1000, 1000) == pytest.approx(99.0)
    midpoint = _training_pct(500, 1000)
    assert 40.0 < midpoint < 99.0


def test_train_uses_largest_fragmented_colmap_submodel(tmp_path: Path):
    """Splat training must share reconstruction's largest-model selection policy."""
    sparse = tmp_path / "sparse"
    for name, image_count in (("0", 1), ("1", 2)):
        submodel = sparse / name
        submodel.mkdir(parents=True)
        headers = [
            f"{index} 1 0 0 0 0 0 0 1 frame_{index}.jpg\n"
            for index in range(1, image_count + 1)
        ]
        (submodel / "images.txt").write_text("".join(headers))
    no_images_model = MagicMock(images=[], points_xyz=np.empty((0, 3)))
    torch = MagicMock()
    torch.cuda.is_available.return_value = False

    with (
        patch.object(
            splat_trainer.colmap_io, "read_model", return_value=no_images_model
        ) as read_model,
        patch.object(splat_trainer.accelerator, "device_str", return_value="cpu") as device_str,
        pytest.raises(RuntimeError, match="no registered images"),
    ):
        splat_trainer._train(
            torch, MagicMock(), tmp_path, tmp_path / "splat.ply",
            TrainerConfig.from_preset({"iterations": 1}), _noop_progress, threading.Event(),
        )

    read_model.assert_called_once_with(sparse / "1")
    device_str.assert_called_once_with(torch, allow_metal=False)


def test_train_splats_clears_cache_with_non_metal_policy(tmp_path: Path):
    torch = MagicMock()

    with (
        patch.object(splat_trainer, "_import_training_deps", return_value=(torch, MagicMock())),
        patch.object(splat_trainer, "_train", return_value={}),
        patch.object(splat_trainer.accelerator, "empty_cache") as empty_cache,
    ):
        splat_trainer.train_splats(
            tmp_path,
            tmp_path / "splat.ply",
            TrainerConfig.from_preset({"iterations": 1}),
            _noop_progress,
            threading.Event(),
        )

    empty_cache.assert_called_once_with(torch, allow_metal=False)


def test_render_thumbnail_uses_non_metal_device_and_cache_policy(tmp_path: Path):
    torch = MagicMock()

    with (
        patch("backend.services.splat_backends.cuda_gsplat.is_available", return_value=True),
        patch.object(splat_trainer, "_import_training_deps", return_value=(torch, MagicMock())),
        patch.object(splat_trainer.accelerator, "device_str", return_value="cpu") as device_str,
        patch.object(splat_trainer.accelerator, "empty_cache") as empty_cache,
    ):
        result = splat_trainer.render_thumbnail(
            tmp_path / "splat.ply", tmp_path / "thumb.jpg", tmp_path
        )

    assert result is None

    device_str.assert_called_once_with(torch, allow_metal=False)
    empty_cache.assert_called_once_with(torch, allow_metal=False)


def test_render_flythrough_uses_non_metal_device_and_cache_policy(tmp_path: Path):
    torch = MagicMock()

    with (
        patch("backend.services.splat_backends.cuda_gsplat.is_available", return_value=True),
        patch.object(splat_trainer, "_import_training_deps", return_value=(torch, MagicMock())),
        patch.object(splat_trainer.shutil, "which", return_value="/usr/bin/ffmpeg"),
        patch.object(splat_trainer.accelerator, "device_str", return_value="cpu") as device_str,
        patch.object(splat_trainer.accelerator, "empty_cache") as empty_cache,
        patch.object(splat_trainer.ply_io, "read_3dgs_ply", side_effect=RuntimeError("bad splat")),
        pytest.raises(RuntimeError, match="bad splat"),
    ):
        splat_trainer.render_flythrough(
            tmp_path / "splat.ply",
            tmp_path / "flythrough.mp4",
            _flythrough_keyframes(),
            fps=30,
            width=8,
            height=8,
        )

    device_str.assert_called_once_with(torch, allow_metal=False)
    empty_cache.assert_called_once_with(torch, allow_metal=False)


class _ArrayTensor:
    def __init__(self, value):
        self._value = np.asarray(value)

    def detach(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return self._value


def test_write_cancel_checkpoint_persists_ply_and_sidecar(tmp_path: Path):
    params = {
        "means": _ArrayTensor([[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]]),
        "sh0": _ArrayTensor([[[0.1, 0.2, 0.3]], [[0.4, 0.5, 0.6]]]),
        "shN": _ArrayTensor(np.zeros((2, 0, 3), dtype=np.float32)),
        "opacities": _ArrayTensor([0.0, 1.0]),
        "scales": _ArrayTensor(np.zeros((2, 3), dtype=np.float32)),
        "quats": _ArrayTensor([[1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]]),
    }
    output_path = tmp_path / "splat.ply"

    result = splat_trainer._write_cancel_checkpoint(
        output_path,
        params,
        completed_iterations=125,
        metrics=[{"iter": 100, "psnr": 12.3, "ssim": 0.45}],
    )

    assert result == output_path
    assert output_path.exists()
    cloud = splat_trainer.ply_io.read_3dgs_ply(output_path)
    assert cloud.means.shape == (2, 3)
    sidecar = json.loads((tmp_path / "splat.ply.checkpoint.json").read_text())
    assert sidecar == {
        "reason": "cancelled_by_user",
        "completed_iterations": 125,
        "gaussian_count": 2,
        "training_metrics": [{"iter": 100, "psnr": 12.3, "ssim": 0.45}],
    }


# --- render_flythrough / ffmpeg plumbing (issue #626) ------------------------
#
# The deadlock is between two blocking writes, so a faithful reproduction would
# hang the suite. Instead the fake below raises the moment ffmpeg *would* block,
# turning "this deadlocks" into "this fails fast".


class _StderrPipeFull(RuntimeError):
    """Raised where the real ffmpeg would block writing into an undrained pipe."""


class _FakeStdin:
    def __init__(self, process: _FakeFfmpeg):
        self._process = process
        self.closed = False
        self.frames_written = 0

    def write(self, data: bytes) -> int:
        assert not self.closed, "wrote a frame after closing ffmpeg's stdin"
        self.frames_written += 1
        self._process.consume_frame()
        return len(data)

    def close(self) -> None:
        self.closed = True


class _FakeFfmpeg:
    """Stand-in for the ffmpeg child, modelling only what issue #626 turns on.

    ffmpeg chatters on stderr as it consumes frames, and an OS pipe holds a few
    KB before its writer blocks — a few KB being the Windows ``CreatePipe``
    default, and Windows is this project's primary target.
    """

    pipe_capacity = 4096
    progress_line = (
        b"frame=  120 fps= 29 q=28.0 size=    1024kB time=00:00:04.00 bitrate=N/A speed=1x\r"
    )

    def __init__(self, command, *, stdin=None, stdout=None, stderr=None, exit_code=0):
        self.command = list(command)
        self.stdin = _FakeStdin(self)
        self.returncode = None
        self.killed = False
        self.exit_code = exit_code
        self._stderr_sink = stderr
        self._unread_pipe_bytes = 0
        self._output_path = Path(self.command[-1])
        # Real ffmpeg opens its output the moment it starts, so a render that dies
        # mid-loop leaves a partial file on disk for the caller to clean up.
        self._output_path.parent.mkdir(parents=True, exist_ok=True)
        self._output_path.write_bytes(b"")

    def _emit_stderr(self, blob: bytes) -> None:
        if self._stderr_sink is subprocess.PIPE:
            self._unread_pipe_bytes += len(blob)
            if self._unread_pipe_bytes > self.pipe_capacity:
                raise _StderrPipeFull(
                    "ffmpeg blocked writing stderr into a pipe nobody is draining "
                    "(the real process would deadlock against our stdin write)"
                )
        elif self._stderr_sink not in (None, subprocess.DEVNULL):
            self._stderr_sink.write(blob)

    def consume_frame(self) -> None:
        self._emit_stderr(self.progress_line)

    def wait(self, timeout=None):
        if self.returncode is None:
            self._emit_stderr(b"[libx264 @ 0xdead] the encoder had something to say\n")
            if self.exit_code == 0:
                self._output_path.parent.mkdir(parents=True, exist_ok=True)
                self._output_path.write_bytes(b"not really an mp4")
            self.returncode = self.exit_code
        return self.returncode

    def poll(self):
        return self.returncode

    def kill(self) -> None:
        # Mirrors Popen.kill(): a no-op once the process has been reaped.
        if self.returncode is None:
            self.killed = True
            self.returncode = -9


@contextmanager
def _fake_render_stack(spawned: list, *, exit_code: int = 0, rasterize=None):
    """Run render_flythrough against fake torch/gsplat/ffmpeg on a CPU-only box."""
    torch = MagicMock()
    torch.cuda.is_available.return_value = False
    frame = _ArrayTensor(np.zeros((8, 8, 3)))

    def popen(command, **kwargs):
        process = _FakeFfmpeg(command, exit_code=exit_code, **kwargs)
        spawned.append(process)
        return process

    with (
        patch("backend.services.splat_backends.cuda_gsplat.is_available", return_value=True),
        patch.object(
            splat_trainer, "_import_training_deps", return_value=(torch, MagicMock())
        ),
        patch.object(splat_trainer.shutil, "which", return_value="/usr/bin/ffmpeg"),
        patch.object(splat_trainer.ply_io, "read_3dgs_ply", return_value=MagicMock()),
        patch.object(
            splat_trainer,
            "_rasterize_cloud",
            side_effect=rasterize or (lambda *a, **k: frame),
        ),
        patch.object(splat_trainer.subprocess, "Popen", side_effect=popen),
    ):
        yield


def _flythrough_keyframes(duration_s: float = 4.0) -> list[dict]:
    return [
        {"position": [0.0, 0.0, 0.0], "target": [0.0, 0.0, 1.0], "duration_s": duration_s},
        {"position": [1.0, 0.5, 0.0], "target": [1.0, 0.0, 1.0], "duration_s": duration_s},
    ]


def _render_flythrough(tmp_path: Path, cancel: threading.Event | None = None) -> Path:
    return splat_trainer.render_flythrough(
        tmp_path / "splat.ply", tmp_path / "flythrough.mp4", _flythrough_keyframes(),
        fps=30, width=8, height=8, cancel=cancel,
    )


def test_render_flythrough_survives_more_ffmpeg_stderr_than_a_pipe_holds(tmp_path: Path):
    """#626: stderr must not be a pipe left undrained until the frame loop ends."""
    spawned: list[_FakeFfmpeg] = []
    with _fake_render_stack(spawned):
        result = _render_flythrough(tmp_path)

    # 121 frames of progress chatter is ~10 KB — well past a Windows pipe buffer.
    assert spawned[0].stdin.frames_written == 121
    assert result == tmp_path / "flythrough.mp4"
    assert result.exists()


def test_render_flythrough_asks_ffmpeg_to_stop_chattering(tmp_path: Path):
    """Progress lines are the bulk of the volume; -nostats keeps stderr tiny."""
    spawned: list[_FakeFfmpeg] = []
    with _fake_render_stack(spawned):
        _render_flythrough(tmp_path)

    command = spawned[0].command
    assert "-nostats" in command
    assert command[command.index("-loglevel") + 1] == "error"


def test_render_flythrough_reaps_ffmpeg_when_a_frame_fails(tmp_path: Path):
    """#626: a raise inside the write loop must not leave an orphan ffmpeg."""
    spawned: list[_FakeFfmpeg] = []
    calls = {"n": 0}

    def exploding_rasterize(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] > 5:
            raise RuntimeError("CUDA kernel went sideways")
        return _ArrayTensor(np.zeros((8, 8, 3)))

    with (
        _fake_render_stack(spawned, rasterize=exploding_rasterize),
        pytest.raises(RuntimeError, match="CUDA kernel went sideways"),
    ):
        _render_flythrough(tmp_path)

    process = spawned[0]
    assert process.stdin.closed
    assert process.killed, "ffmpeg was left running after the render blew up"
    assert process.returncode is not None
    assert not (tmp_path / "flythrough.mp4").exists(), "partial .mp4 survived the failure"
    # The lock has to be free for the next GPU job, whatever happened here.
    assert splat_trainer._GPU_LOCK.acquire(timeout=0)
    splat_trainer._GPU_LOCK.release()


def test_render_flythrough_ends_an_ffmpeg_that_takes_no_more_frames(tmp_path: Path):
    """#1209: the write would block for ever, so a timer kills ffmpeg, which breaks the pipe."""
    spawned: list[_FakeFfmpeg] = []

    def stalled(*_args, **_kwargs):
        deadline = time.monotonic() + 5
        while not spawned[0].killed and time.monotonic() < deadline:
            time.sleep(0.01)
        raise BrokenPipeError

    with (
        _fake_render_stack(spawned, rasterize=stalled),
        patch("backend.services.splat_backends.cuda_gsplat.get_step_limit_s", return_value=0.05),
        pytest.raises(RuntimeError, match="took too long"),
    ):
        _render_flythrough(tmp_path)

    assert spawned[0].killed
    assert not (tmp_path / "flythrough.mp4").exists()


@pytest.mark.parametrize("message", [b"No space left on device\n", b""])
def test_render_flythrough_reports_why_ffmpeg_stopped_early(tmp_path: Path, message: bytes):
    """#1168: an ffmpeg that dies mid-render was reported only as a broken pipe."""
    spawned: list[_FakeFfmpeg] = []

    def dies_on_third_frame(self):
        if self.stdin.frames_written == 3:
            self._stderr_sink.write(message)
            self.returncode = 228
        if self.returncode is not None:
            raise BrokenPipeError(32, "Broken pipe")

    with (
        _fake_render_stack(spawned),
        patch.object(_FakeFfmpeg, "consume_frame", dies_on_third_frame),
        # A real pipe flushes on close, so closing fails too once the reader is gone.
        patch.object(_FakeStdin, "close", side_effect=BrokenPipeError(32, "Broken pipe")),
        pytest.raises(RuntimeError, match="ffmpeg failed") as caught,
    ):
        _render_flythrough(tmp_path)

    assert (message.decode().strip() or "exit code 228") in str(caught.value)
    assert not (tmp_path / "flythrough.mp4").exists()
    assert splat_trainer._GPU_LOCK.acquire(timeout=0)
    splat_trainer._GPU_LOCK.release()


def test_render_flythrough_stops_on_cancel(tmp_path: Path):
    """A set cancel Event must stop the frame loop within a frame (#733)."""
    spawned: list[_FakeFfmpeg] = []
    cancel = threading.Event()
    calls = {"n": 0}

    def cancelling_rasterize(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 3:
            cancel.set()
        return _ArrayTensor(np.zeros((8, 8, 3)))

    with (
        _fake_render_stack(spawned, rasterize=cancelling_rasterize),
        pytest.raises(splat_trainer.ReconstructionCancelled, match="Cancelled by user"),
    ):
        _render_flythrough(tmp_path, cancel=cancel)

    # 121 frames without the cancel check; the render stopped one frame after the set.
    assert spawned[0].stdin.frames_written == 3
    process = spawned[0]
    assert process.stdin.closed
    assert process.killed, "ffmpeg was left running after the cancel"
    assert not (tmp_path / "flythrough.mp4").exists(), "partial .mp4 survived the cancel"
    # The lock has to be free for the next GPU job.
    assert splat_trainer._GPU_LOCK.acquire(timeout=0)
    splat_trainer._GPU_LOCK.release()


def test_render_flythrough_runs_to_completion_without_a_cancel_event(tmp_path: Path):
    """Callers that omit the Event keep the old behaviour (#733)."""
    spawned: list[_FakeFfmpeg] = []
    with _fake_render_stack(spawned):
        result = _render_flythrough(tmp_path)

    assert spawned[0].stdin.frames_written == 121
    assert result.exists()


def test_render_flythrough_surfaces_ffmpeg_stderr_when_encoding_fails(tmp_path: Path):
    spawned: list[_FakeFfmpeg] = []
    with (
        _fake_render_stack(spawned, exit_code=1),
        pytest.raises(RuntimeError, match="the encoder had something to say"),
    ):
        _render_flythrough(tmp_path)


class _FakeTensor(np.ndarray):
    """A numpy array with the few tensor methods the neighbor search calls."""

    device = SimpleNamespace(type="cuda")

    def element_size(self):
        return self.itemsize

    def topk(self, k, largest):
        assert not largest
        return SimpleNamespace(values=np.sort(self, axis=1)[:, :k])

    def mean(self, dim):
        return np.mean(np.asarray(self), axis=dim)

    def clamp_min(self, low):
        return np.maximum(self, low)

    def repeat(self, *sizes):
        return np.tile(np.asarray(self), sizes)


class _FakeTorch:
    """Records the size of every distance matrix; *memory* answers the free-memory query."""

    def __init__(self, memory):
        self.cuda = SimpleNamespace(mem_get_info=memory)
        self.chunk_rows: list[int] = []

    def cdist(self, a, b, compute_mode):
        assert compute_mode == "donot_use_mm_for_euclid_dist"
        self.chunk_rows.append(len(a))
        return np.linalg.norm(a[:, None, :] - b[None, :, :], axis=-1).view(_FakeTensor)

    def empty(self, count, device):
        return np.empty(count, dtype=np.float32).view(_FakeTensor)

    def full(self, shape, value, device):
        return np.full(shape, value, dtype=np.float32)

    log = staticmethod(np.log)


def _initial_scales(points: np.ndarray, memory) -> tuple[np.ndarray, list[int]]:
    torch = _FakeTorch(memory)
    scales = cuda_gsplat._initial_log_scales(
        torch, np.asarray(points, dtype=np.float32).view(_FakeTensor)
    )
    return np.asarray(scales), torch.chunk_rows


def _reference_scales(points: np.ndarray) -> np.ndarray:
    points = np.asarray(points, dtype=np.float64)
    dists = np.linalg.norm(points[:, None] - points[None], axis=-1)
    np.fill_diagonal(dists, np.inf)
    nearest = np.sort(dists, axis=1)[:, : min(3, len(points) - 1)].mean(axis=1)
    return np.tile(np.log(np.maximum(nearest, 1e-6))[:, None], (1, 3))


def test_initial_scales_are_the_same_for_every_amount_of_free_memory():
    points = np.random.default_rng(975).normal(size=(300, 3))
    points[10:16] = points[0]  # more copies than the three neighbors
    plenty, chunks = _initial_scales(points, lambda _device: (2**32, 2**32))
    assert chunks == [300]
    np.testing.assert_allclose(plenty, _reference_scales(points), atol=1e-5)

    for free in (0, 50_000, 1_000_000, 3_000_000):
        scales, chunks = _initial_scales(points, lambda _device, free=free: (free, 2**32))
        assert sum(chunks) == 300
        # Matrix, sorted values and int64 indices with a copy of each, in half the free memory.
        assert max(chunks) == 1 or max(chunks) * 300 * (4 + 2 * (4 + 8)) <= free // 2
        assert len(chunks) > 1
        np.testing.assert_array_equal(scales, plenty)


def test_neighbor_chunks_shrink_as_the_cloud_grows_and_stay_capped():
    torch = _FakeTorch(lambda _device: (2 * 10**9, 4 * 10**9))
    rows = {
        n: cuda_gsplat._neighbor_chunk_rows(
            torch, np.empty((n, 3), dtype=np.float32).view(_FakeTensor)
        )
        for n in (1_000, 100_000, 1_000_000)
    }
    assert rows == {1_000: 4096, 100_000: 357, 1_000_000: 35}


@pytest.mark.parametrize("error", [RuntimeError, ValueError, AssertionError, AttributeError])
def test_initial_scales_survive_a_failing_memory_query(monkeypatch, caplog, error):
    monkeypatch.setattr(cuda_gsplat, "_NEIGHBOR_FALLBACK_BYTES", 100_000)
    points = np.random.default_rng(976).normal(size=(200, 3))

    def broken(_device):
        raise error("no memory statistics")

    scales, chunks = _initial_scales(points, broken)

    assert max(chunks) == 100_000 // (200 * 28)
    assert "Free GPU memory is unknown" in caplog.text
    np.testing.assert_allclose(scales, _reference_scales(points), atol=1e-5)


def test_initial_scales_off_cuda_never_ask_for_gpu_memory(monkeypatch):
    monkeypatch.setattr(_FakeTensor, "device", SimpleNamespace(type="cpu"))
    memory = MagicMock()
    _initial_scales(np.eye(3), memory)
    memory.assert_not_called()


@pytest.mark.parametrize("n", [0, 1, 2, 3, 4])
def test_initial_scales_of_tiny_clouds(n):
    points = np.arange(n * 3, dtype=np.float32).reshape(n, 3)
    scales, _ = _initial_scales(points, lambda _device: (0, 0))
    assert scales.shape == (n, 3)
    if n < 2:
        np.testing.assert_allclose(scales, np.log(0.01))
    else:
        np.testing.assert_allclose(scales, _reference_scales(points), rtol=1e-5)


def test_render_flythrough_stops_an_ffmpeg_that_never_finishes(tmp_path: Path, monkeypatch):
    def hung(self, timeout=None):
        if self.killed:
            return -9
        assert timeout is not None, "waited for ffmpeg without a limit"
        raise subprocess.TimeoutExpired(self.command, timeout)

    monkeypatch.setattr(_FakeFfmpeg, "wait", hung)
    spawned: list[_FakeFfmpeg] = []
    with _fake_render_stack(spawned), pytest.raises(RuntimeError, match="did not finish"):
        _render_flythrough(tmp_path)

    assert spawned[0].killed
    assert not (tmp_path / "flythrough.mp4").exists()
