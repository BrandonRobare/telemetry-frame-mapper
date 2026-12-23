"""Splat cleanup must stay usable at the size of a real splat (#975).

Run with: pytest -s tests/perf/test_splat_neighbours_scaling.py
"""

from __future__ import annotations

import time

import numpy as np
import pytest

from backend.services.splat_cleanup import _mean_knn_distance

pytestmark = pytest.mark.perf


def _cloud(coincident: int) -> np.ndarray:
    rng = np.random.default_rng(975)
    points = rng.normal(size=(200_000, 3)) * [50.0, 50.0, 4.0]
    points[:coincident] = 0.0
    return points.astype(np.float32)


@pytest.mark.parametrize("coincident", [0, 100_000])
def test_200k_gaussians_are_searched_within_budget(coincident: int) -> None:
    points = _cloud(coincident)

    started = time.perf_counter()
    distances = _mean_knn_distance(points, 20)
    elapsed = time.perf_counter() - started

    print(f"\n{len(points)} points, {coincident} coincident: {elapsed:.3f}s")
    assert np.isfinite(distances).all()
    # About half a second on a laptop; one scan of the cloud per point takes minutes.
    assert elapsed < 10
