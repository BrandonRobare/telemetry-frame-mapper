from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest


def test_selects_smallest_candidate_that_reaches_preregistered_growth() -> None:
    from scripts.benchmark_metal_presets import select_quick_iterations

    runs = [
        {"iterations": 1250, "growth_ratio": 1.04},
        {"iterations": 1500, "growth_ratio": 1.19},
        {"iterations": 2000, "growth_ratio": 1.31},
        {"iterations": 2500, "growth_ratio": 1.72},
    ]

    assert select_quick_iterations(runs, minimum_growth_ratio=1.25) == 2000


def test_selection_fails_when_no_candidate_densifies_enough() -> None:
    from scripts.benchmark_metal_presets import select_quick_iterations

    runs = [
        {"iterations": 1250, "growth_ratio": 1.00},
        {"iterations": 3000, "growth_ratio": 1.24},
    ]

    with pytest.raises(RuntimeError, match="No candidate reached 1.250x"):
        select_quick_iterations(runs, minimum_growth_ratio=1.25)


@pytest.mark.parametrize(
    ("probe_count", "probe_rss", "expected"),
    [
        (165_000, 4_000_000_000, 500_000),
        (150_000, 4_000_000_000, 350_000),
        (165_000, 6_000_000_000, 350_000),
    ],
)
def test_cap_probe_requires_output_gain_and_memory_headroom(
    probe_count: int, probe_rss: int, expected: int
) -> None:
    from scripts.benchmark_metal_presets import select_quick_cap

    assert select_quick_cap(
        base_cap=350_000,
        base_count=150_000,
        probe_cap=500_000,
        probe_count=probe_count,
        probe_rss_bytes=probe_rss,
        memory_bytes=8_000_000_000,
        minimum_count_gain=1.10,
        maximum_memory_fraction=0.70,
    ) == expected


def test_each_call_runs_in_its_own_new_process() -> None:
    from scripts.benchmark_metal_presets import _in_fresh_process

    first, second = _in_fresh_process(os.getpid), _in_fresh_process(os.getpid)

    assert len({first, second, os.getpid()}) == 3


def test_every_candidate_and_the_cap_probe_report_their_own_process_peak(
    monkeypatch, tmp_path: Path
) -> None:
    from backend.services import colmap_io
    from backend.services.splat_backends import metal_msplat
    from scripts import benchmark_metal_presets as presets

    peaks = {(1250, 350_000): 300, (1500, 350_000): 200, (1250, 500_000): 100}
    current: list[int] = []

    def train(colmap_dir, output_path, config, progress, cancel):
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_bytes(b"ply")
        current.append(peaks[config.iterations, config.max_gaussians])
        return {"gaussian_count": 20}

    fresh: list[object] = []

    def in_fresh_process(function, *args):
        fresh.append(function)
        return function(*args)

    backend = SimpleNamespace(is_available=lambda: True, train=train)
    monkeypatch.setattr(metal_msplat, "METAL_MSPLAT_BACKEND", backend)
    monkeypatch.setattr(presets, "_in_fresh_process", in_fresh_process)
    monkeypatch.setattr(presets, "_maximum_rss_bytes", lambda: current[-1])
    monkeypatch.setattr(presets, "_sysctl", lambda name: "1000")
    monkeypatch.setattr(presets.importlib.metadata, "version", lambda name: "0")
    model = SimpleNamespace(points_xyz=SimpleNamespace(shape=(10, 3)), images=[])
    monkeypatch.setattr(colmap_io, "pick_best_submodel", lambda path: tmp_path)
    monkeypatch.setattr(colmap_io, "read_model", lambda path: model)
    output = tmp_path / "evidence.json"
    monkeypatch.setattr(
        sys,
        "argv",
        ["x", "--colmap-dir", str(tmp_path), "--output", str(output)]
        + ["--fixture-commit", "c", "--image-manifest-sha256", "m", "--candidates", "1250,1500"],
    )

    assert presets.main() == 0
    evidence = json.loads(output.read_text())
    assert fresh == [presets._train_candidate] * 3
    assert [run["maximum_rss_bytes"] for run in evidence["runs"]] == [300, 200]
    assert evidence["cap_probe"]["maximum_rss_bytes"] == 100
    assert set(evidence["runs"][0]) == {
        "iterations",
        "gaussian_count",
        "growth_ratio",
        "wall_seconds",
        "maximum_rss_bytes",
        "output_sha256",
    }
    assert evidence["runs"][0]["output_sha256"] == hashlib.sha256(b"ply").hexdigest()
