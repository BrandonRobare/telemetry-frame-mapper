"""Overlap must cost what the footprints' neighbours cost, not every pair (#975).

Run with: pytest -s tests/perf/test_coverage_scaling.py
"""

from __future__ import annotations

import json
import math
import statistics
import time

import pytest
from shapely.geometry import box, mapping

from backend.services.coverage import run_coverage

pytestmark = pytest.mark.perf

SIZES = (500, 1000, 2000)
# About 0.4 s on the machine the budget was set on; the rest is headroom for CI runners.
BUDGET_AT_2000_S = 3.0


def _rect(x: float, y: float, w: float, h: float) -> str:
    return json.dumps(mapping(box(x, y, x + w, y + h)))


def _survey_grid(n: int) -> tuple[list[str], str]:
    """A square block stepping 60 % of a footprint, so overlap stays local."""
    side = math.ceil(math.sqrt(n))
    footprints = [
        _rect(10 + (i % side) * 3e-4, 45 + (i // side) * 2e-4, 5e-4, 3.4e-4) for i in range(n)
    ]
    return footprints, _rect(10, 45, side * 3e-4, side * 2e-4)


def test_coverage_scales_with_neighbours_not_pairs() -> None:
    medians = []
    for n in SIZES:
        footprints, target = _survey_grid(n)
        run_coverage(footprints, target)
        times = []
        for _ in range(5):
            started = time.perf_counter()
            result = run_coverage(footprints, target)
            times.append(time.perf_counter() - started)
        medians.append(statistics.median(times))
        print(f"\n{n} footprints: median {medians[-1]:.3f}s ({min(times):.3f}-{max(times):.3f})")
        assert result["overlap_geojson"]

    exponent = statistics.linear_regression(
        [math.log(n) for n in SIZES], [math.log(t) for t in medians]
    ).slope
    print(f"growth exponent {exponent:.2f}")
    assert exponent < 1.3
    assert medians[-1] < BUDGET_AT_2000_S
