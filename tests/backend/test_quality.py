from __future__ import annotations

import os
import tempfile
from unittest.mock import patch

import cv2
import numpy as np
import piexif
import pytest
from PIL import Image as PILImage

from backend.services.quality import (
    flag_image,
    read_grayscale,
    score_brightness,
    score_sharpness,
)


def make_temp_jpeg(array: np.ndarray) -> str:
    fd, path = tempfile.mkstemp(suffix=".jpg")
    os.close(fd)
    cv2.imwrite(path, array)
    return path


def test_sharp_image_scores_high():
    img = np.zeros((100, 100), dtype=np.uint8)
    img[::2, ::2] = 255
    img[1::2, 1::2] = 255
    path = make_temp_jpeg(img)
    score = score_sharpness(read_grayscale(path))
    assert score > 100
    os.unlink(path)


def test_blurry_image_scores_low():
    img = np.full((100, 100), 128, dtype=np.uint8)
    path = make_temp_jpeg(img)
    score = score_sharpness(read_grayscale(path))
    assert score < 10
    os.unlink(path)


def test_brightness_dark_image():
    img = np.full((100, 100), 20, dtype=np.uint8)
    path = make_temp_jpeg(img)
    assert score_brightness(read_grayscale(path)) < 50
    os.unlink(path)


def test_brightness_bright_image():
    img = np.full((100, 100), 240, dtype=np.uint8)
    path = make_temp_jpeg(img)
    assert score_brightness(read_grayscale(path)) > 210
    os.unlink(path)


def test_flag_good():
    assert flag_image(sharpness=200.0, brightness=128.0, has_gps=True) == "good"


def test_flag_blurry():
    assert flag_image(sharpness=50.0, brightness=128.0, has_gps=True) == "blurry"


def test_flag_dark():
    assert flag_image(sharpness=200.0, brightness=30.0, has_gps=True) == "dark"


def test_flag_bright():
    assert flag_image(sharpness=200.0, brightness=220.0, has_gps=True) == "bright"


def test_flag_no_gps():
    assert flag_image(sharpness=200.0, brightness=128.0, has_gps=False) == "no_gps"


def _noise(shape, dtype=np.uint8) -> np.ndarray:
    high = np.iinfo(dtype).max
    return np.random.default_rng(975).integers(0, high, shape, dtype)


def _write(tmp_path, kind: str) -> str:
    if kind == "exif_rotated":
        path = str(tmp_path / "rotated.jpg")
        exif = piexif.dump({"0th": {piexif.ImageIFD.Orientation: 6}})
        PILImage.fromarray(_noise((30, 50, 3))).save(path, exif=exif)
        return path
    name, array = {
        "colour": ("colour.jpg", _noise((48, 64, 3))),
        "grayscale": ("gray.png", _noise((48, 64))),
        "sixteen_bit": ("deep.png", _noise((48, 64), np.uint16)),
        "tiny": ("tiny.png", _noise((1, 1))),
    }[kind]
    path = str(tmp_path / name)
    assert cv2.imwrite(path, array)
    return path


@pytest.mark.parametrize("kind", ["colour", "grayscale", "sixteen_bit", "exif_rotated", "tiny"])
def test_scores_match_a_separate_decode_per_score(tmp_path, kind):
    path = _write(tmp_path, kind)
    first = cv2.imread(path, cv2.IMREAD_GRAYSCALE)
    second = cv2.imread(path, cv2.IMREAD_GRAYSCALE)

    gray = read_grayscale(path)

    assert score_sharpness(gray) == float(cv2.Laplacian(first, cv2.CV_64F).var())
    assert score_brightness(gray) == float(np.mean(second))


@pytest.mark.parametrize("content", [None, b"\x00not an image" * 64])
def test_missing_or_undecodable_file_raises_instead_of_returning_an_image(tmp_path, content):
    """A made-up score would be flagged as if it were measured."""
    path = tmp_path / "corrupt.jpg"
    if content is not None:
        path.write_bytes(content)

    with pytest.raises(ValueError, match="corrupt.jpg"):
        read_grayscale(str(path))


def test_import_decodes_each_frame_once_for_scoring(tmp_path, setup_test_db):
    from backend.db.models import Image as ImageModel
    from tests.backend.test_ingest_orchestrator import (
        _import_folder,
        _make_gps_jpg,
        _new_session,
    )

    db, session = _new_session("one-decode", tmp_path)
    for name in ("a.jpg", "b.jpg", "c.jpg"):
        _make_gps_jpg(tmp_path, name, lat=35.0, lon=-80.0)

    with patch.object(cv2, "imread", wraps=cv2.imread) as imread:
        _import_folder(session.id, tmp_path)

    assert imread.call_count == 3
    db.expire_all()
    images = db.query(ImageModel).filter(ImageModel.session_id == session.id).all()
    assert len(images) == 3
    assert all(img.sharpness_score is not None for img in images)
    assert all(img.brightness_score is not None for img in images)
