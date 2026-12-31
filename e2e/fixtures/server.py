"""Run the packaged backend with local test tools and a CPU-only splat producer."""

import os
import signal
import sys
from pathlib import Path
from unittest.mock import patch

import numpy as np
import piexif
from PIL import Image

from backend.__main__ import main
from backend.services.ply_io import GaussianCloud, write_3dgs_ply
from backend.services.splat_backends.metal_msplat import save_picture


def capture(directory, located=True):
    directory.mkdir()
    rng = np.random.default_rng(961)
    for i in range(4):
        gps = {
            piexif.GPSIFD.GPSLatitudeRef: b"N",
            piexif.GPSIFD.GPSLatitude: ((40, 1), (0, 1), (i // 2, 1)),
            piexif.GPSIFD.GPSLongitudeRef: b"W",
            piexif.GPSIFD.GPSLongitude: ((81, 1), (0, 1), (i % 2, 1)),
            piexif.GPSIFD.GPSAltitude: (100, 1),
        }
        timestamp = f"2026:01:01 12:00:0{i}".encode()
        exif = piexif.dump(
            {"GPS": gps if located else {}, "Exif": {piexif.ExifIFD.DateTimeOriginal: timestamp}}
        )
        pixels = rng.integers(32, 224, size=(180, 240, 3), dtype=np.uint8)
        photo = directory / f"frame_{i}.jpg"
        Image.fromarray(pixels).save(photo, exif=exif)
        if located:  # the height above take-off, without which there is no footprint
            with photo.open("ab") as f:
                f.write(b'<x drone-dji:RelativeAltitude="+100.00"/>')


class FixtureTrainer:
    def is_available(self):
        return True

    def train(self, colmap_dir, output_path, config, progress_cb, cancel, *, picture=None):
        # Enough rows to retain a visible cloud after the real 10% preview pruning.
        count = 128
        rng = np.random.default_rng(961)
        # A flat patch of small solid splats, so clicks have a surface to land on. In the
        # fixture's COLMAP frame the cameras lie in z = 0 and z is up.
        ground = np.stack(np.meshgrid(np.linspace(-0.25, 0.25, 16), np.linspace(-0.1, 0.1, 8)), -1)
        cloud = GaussianCloud(
            means=np.column_stack([ground.reshape(-1, 2), np.zeros(count)]),
            sh0=rng.uniform(-1, 1, (count, 3)),
            shN=np.empty((count, 0, 3)),
            opacities=np.linspace(2, 4, count),
            scales=np.full((count, 3), -4.5),
            quats=np.tile([1.0, 0.0, 0.0, 0.0], (count, 1)),
        )
        write_3dgs_ply(output_path, cloud)
        if picture:
            save_picture(np.full((1200, 1600, 3), 0.4), picture)
        return {"gaussian_count": count}


if __name__ == "__main__":
    # Stop even if the browser worker is killed before fixture teardown.
    signal.alarm(240)
    if os.environ.get("TFM_E2E_TESLA"):
        import tesla  # the real FFmpeg, unlike the other journeys

        tesla.serve()
        sys.exit()
    os.environ["PATH"] = f"{Path(__file__).parent / 'bin'}:{os.environ['PATH']}"
    capture(Path("capture"))
    capture(Path("capture-nogps"), located=False)
    with patch(
        "backend.services.reconstruction.pipeline.get_training_backend",
        return_value=FixtureTrainer(),
    ):
        main()
