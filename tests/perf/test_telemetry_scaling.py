"""A long flight must not cost a full telemetry scan per frame (#976).

Run with: pytest -s tests/perf/test_telemetry_scaling.py
"""

from __future__ import annotations

import time
from pathlib import Path

import pytest

from drone_video_geotagger.frames import build_frame_tags
from drone_video_geotagger.telemetry import TelemetryPoint

pytestmark = pytest.mark.perf


class _CountingPoint(TelemetryPoint):
    reads = 0

    def __getattribute__(self, name: str) -> object:
        if name == "start_s":
            _CountingPoint.reads += 1
        return super().__getattribute__(name)


def test_frame_tagging_reads_each_telemetry_point_a_bounded_number_of_times() -> None:
    # 30 minutes at 30 samples per second, 3,600 frames. Every tenth sample has no fix
    # outside the tagged times' reach, so the no-fix index is not trivially empty.
    points = [
        _CountingPoint(i / 30, (i + 1) / 30, 1 + i * 1e-6, 2.0, 100.0) for i in range(54_000)
    ]
    points += [_CountingPoint(1800 + i, 1801 + i, 0.0, 0.0, 0.0) for i in range(5_400)]
    frames = [(Path(f"frame_{i:05d}.jpg"), i) for i in range(1, 3601)]
    _CountingPoint.reads = 0

    started = time.perf_counter()
    tags = build_frame_tags(frames, points, Path("out"), 2.0, 0.0, None)
    elapsed = time.perf_counter() - started

    print(f"\n{_CountingPoint.reads} start_s reads, {elapsed:.3f}s")
    assert len(tags) == 3600
    # Indexing reads every point once or twice and each frame a handful more; one scan
    # per frame would be two hundred million.
    assert _CountingPoint.reads < 2 * len(points) + 10 * len(frames)
