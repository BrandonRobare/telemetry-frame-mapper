"""Run the app's COLMAP steps on a synthetic scene. CI pipes this into the Docker image."""

import tempfile
import threading
from pathlib import Path

import cv2
import numpy as np

from backend.services.reconstruction.colmap import _run_colmap

VIEWS = 6


def write_views(folder: Path) -> None:
    """Views of textured blocks at several depths, from a camera moving sideways."""
    rng = np.random.default_rng(0)

    def texture(height: int, width: int) -> np.ndarray:
        noise = rng.integers(0, 256, (height // 4, width // 4), dtype=np.uint8)
        return cv2.resize(noise, (width, height), interpolation=cv2.INTER_CUBIC)

    ground = texture(600, 1200)
    blocks = [
        (30 + 190 * row, 60 + 170 * column, 55 + 12 * ((row + 2 * column) % 5), texture(110, 110))
        for row in range(3)
        for column in range(9)
    ]
    for view in range(VIEWS):
        image = ground[:, view * 40 : view * 40 + 800].copy()
        # Far to near, so nearer blocks cover farther ones.
        for top, left, shift, patch in sorted(blocks, key=lambda block: block[2]):
            x = left + 100 - view * shift
            x0, x1 = max(x, 0), min(x + 110, 800)
            if x0 < x1:
                image[top : top + 110, x0:x1] = patch[:, x0 - x : x1 - x]
        cv2.imwrite(str(folder / f"view_{view}.png"), image)


def main() -> None:
    with tempfile.TemporaryDirectory() as directory:
        workspace = Path(directory)
        (workspace / "images").mkdir()
        (workspace / "sparse").mkdir()
        write_views(workspace / "images")
        registered = _run_colmap(workspace, lambda step, _pct: print(step), threading.Event())
        print(f"registered {registered} of {VIEWS} views")
        if registered != VIEWS:
            raise SystemExit("COLMAP did not register every view")


if __name__ == "__main__":
    main()
