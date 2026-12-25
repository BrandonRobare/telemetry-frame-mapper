"""Overlap must cost what the footprints' neighbours cost, not every pair (#975).

Run with: pytest -s tests/perf/test_coverage_scaling.py
"""

from __future__ import annotations

import json
import math
import statistics
import timeit
from functools import partial

import pytest
from shapely.geometry import box, mapping

from backend.services.coverage import run_coverage

pytestmark = pytest.mark.perf

# Large enough that all-pairs work shows up in the growth, well clear of the limit.
SIZES = (1000, 2000, 4000)
ROUNDS = 5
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
    timers = []
    for n in SIZES:
        footprints, target = _survey_grid(n)
        assert run_coverage(footprints, target)["overlap_geojson"]  # also warms up
        timers.append(timeit.Timer(partial(run_coverage, footprints, target)))

    # The fastest run is the one least disturbed by other work (timeit also pauses the
    # garbage collector). Taking the sizes in turn spreads a slow spell over all of them.
    rounds = [[timer.timeit(number=1) for timer in timers] for _ in range(ROUNDS)]
    best = [min(times) for times in zip(*rounds, strict=True)]
    for n, seconds in zip(SIZES, best, strict=True):
        print(f"\n{n} footprints: fastest {seconds:.3f}s")

    exponent = statistics.linear_regression(
        [math.log(n) for n in SIZES], [math.log(t) for t in best]
    ).slope
    print(f"growth exponent {exponent:.2f}")
    assert exponent < 1.3
    assert best[SIZES.index(2000)] < BUDGET_AT_2000_S
