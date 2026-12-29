from __future__ import annotations

import io
import random
from pathlib import Path
from unittest.mock import patch

import piexif
import pytest
from PIL import Image as PILImage


def _make_test_jpg(folder: Path, name: str) -> Path:
    p = folder / name
    img = PILImage.new("RGB", (100, 100), color=(128, 128, 128))
    img.save(str(p))
    return p


def test_import_endpoint_bad_folder(client):
    with patch("backend.routers.sessions.start_import") as mock_start:
        resp = client.post(
            "/sessions/import", json={"folder_path": "/nonexistent/path/xyz", "name": "bad"}
        )
    assert resp.status_code == 400  # rejected: absolute path
    mock_start.assert_not_called()


def test_import_endpoint_creates_session(client, tmp_path):
    from backend.core.config import AppConfig

    _make_test_jpg(tmp_path, "frame_001.jpg")
    _make_test_jpg(tmp_path, "frame_002.jpg")
    mock_cfg = AppConfig(imports_dir=str(tmp_path.parent))
    with patch("backend.routers.sessions.get_config", return_value=mock_cfg), patch(
        "backend.routers.sessions.start_import"
    ) as mock_start:
        resp = client.post(
            "/sessions/import",
            json={"folder_path": tmp_path.name, "name": "Test Import"},
        )
    assert resp.status_code == 200
    data = resp.json()
    assert data["name"] == "Test Import"
    assert "id" in data
    mock_start.assert_called_once()
    # start_import should have received session id (first arg) and the resolved folder path
    call_args = mock_start.call_args
    assert call_args.args[0] == data["id"]
    assert call_args.args[1] == tmp_path.resolve()


def test_progress_endpoint_returns_pending(client, tmp_path):
    """After import is kicked off, progress endpoint returns a known status."""
    from backend.core.config import AppConfig

    _make_test_jpg(tmp_path, "p.jpg")
    mock_cfg = AppConfig(imports_dir=str(tmp_path.parent))
    with patch("backend.routers.sessions.get_config", return_value=mock_cfg), patch(
        "backend.routers.sessions.start_import"
    ):
        session_id = client.post(
            "/sessions/import",
            json={"folder_path": tmp_path.name, "name": "prog"},
        ).json()["id"]
    resp = client.get(f"/sessions/{session_id}/progress")
    assert resp.status_code == 200
    assert resp.json()["status"] in ("running", "done", "pending", "unknown")


# ---------------------------------------------------------------------------
# Helpers for _run unit tests
# ---------------------------------------------------------------------------

def _make_gps_jpg(
    folder: Path,
    name: str,
    lat: float = 35.0,
    lon: float = -80.0,
    alt_m: float = 60.96,
    relative_alt: float | None = None,
) -> Path:
    """Create a minimal JPEG with GPS EXIF at given coords."""
    p = folder / name
    img = PILImage.new("RGB", (100, 100), color=(128, 128, 128))

    def to_rational(value: float):
        d = int(abs(value))
        m = int((abs(value) - d) * 60)
        s = round(((abs(value) - d) * 60 - m) * 60 * 100)
        return ((d, 1), (m, 1), (s, 100))

    gps_ifd = {
        piexif.GPSIFD.GPSLatitudeRef: b"N" if lat >= 0 else b"S",
        piexif.GPSIFD.GPSLatitude: to_rational(lat),
        piexif.GPSIFD.GPSLongitudeRef: b"E" if lon >= 0 else b"W",
        piexif.GPSIFD.GPSLongitude: to_rational(abs(lon)),
        piexif.GPSIFD.GPSAltitude: (int(abs(alt_m) * 100), 100),
        piexif.GPSIFD.GPSAltitudeRef: 0,
    }
    exif_dict = {"GPS": gps_ifd}
    exif_bytes = piexif.dump(exif_dict)
    img.save(str(p), "JPEG", exif=exif_bytes)
    if relative_alt is not None:  # the tag a DJI camera and this app's command line write
        with p.open("ab") as f:
            f.write(b'<x drone-dji:RelativeAltitude="%+.2f"/>' % relative_alt)
    return p


def _make_no_gps_jpg(folder: Path, name: str) -> Path:
    """Create a JPEG with zero/no GPS EXIF."""
    p = folder / name
    img = PILImage.new("RGB", (100, 100), color=(100, 100, 100))
    img.save(str(p), "JPEG")
    return p


def _make_zero_denom_gps_jpg(folder: Path, name: str) -> Path:
    """Create a JPEG whose GPS rationals have a zero denominator (corrupt EXIF)."""
    p = folder / name
    img = PILImage.new("RGB", (100, 100), color=(128, 128, 128))
    gps_ifd = {
        piexif.GPSIFD.GPSLatitudeRef: b"N",
        piexif.GPSIFD.GPSLatitude: ((35, 1), (0, 0), (0, 1)),  # zero denominator in minutes
        piexif.GPSIFD.GPSLongitudeRef: b"W",
        piexif.GPSIFD.GPSLongitude: ((80, 1), (0, 0), (0, 1)),
    }
    exif_bytes = piexif.dump({"GPS": gps_ifd})
    img.save(str(p), "JPEG", exif=exif_bytes)
    return p


def _db_factory_for_test():
    """Return a factory that yields a fresh in-memory test DB session."""
    from tests.conftest import TestSessionLocal
    return TestSessionLocal


# ---------------------------------------------------------------------------
# Fix 3: accepted_extensions — PNG is picked up when configured
# ---------------------------------------------------------------------------

def test_run_accepts_png_when_configured(tmp_path, setup_test_db):
    """_run picks up .png files when accepted_extensions includes .png."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="png-test", folder_path=str(tmp_path), photo_count=0,
                           usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    # Create one PNG and one JPEG in the folder.
    png_path = tmp_path / "frame.png"
    PILImage.new("RGB", (100, 100), color=(0, 128, 255)).save(str(png_path), "PNG")
    _make_no_gps_jpg(tmp_path, "frame.jpg")

    ingest_cfg_with_png = {
        "accepted_extensions": [".jpg", ".jpeg", ".png"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config",
               return_value=ingest_cfg_with_png), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    images = db.query(ImageModel).filter(ImageModel.session_id == session.id).all()
    filenames = {img.filename for img in images}
    # Both PNG and JPEG must have been ingested.
    assert "frame.png" in filenames
    assert "frame.jpg" in filenames


def test_run_imports_nested_browser_style_paths(tmp_path, setup_test_db):
    """The shared importer descends into the paths preserved from webkitRelativePath."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    nested = tmp_path / "DCIM" / "100MEDIA"
    nested.mkdir(parents=True)
    frame = _make_no_gps_jpg(nested, "DJI_0001.jpg")
    db = app.state.test_db_session
    session = SessionModel(
        name="nested upload",
        folder_path=str(tmp_path),
        photo_count=0,
        usable_count=0,
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config", return_value=ingest_cfg), patch(
        "backend.core.config.load_config"
    ) as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path / "processed")
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    image = db.query(ImageModel).filter(ImageModel.session_id == session.id).one()
    assert image.filepath == str(frame)
    assert image.filename == "DJI_0001.jpg"


def test_run_disambiguates_duplicate_nested_basenames_and_thumbnails(tmp_path, setup_test_db):
    """Case-variant sibling names retain distinct records and thumbnail contents.

    Previously xfail-strict on macOS: default APFS collapsed the case-variant
    thumb paths. Thumbnail names now carry the image id (#831), so the test
    passes everywhere — the xfail was removed with the cause.
    """
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    first_folder = tmp_path / "flight-a"
    second_folder = tmp_path / "flight-b"
    first_folder.mkdir()
    second_folder.mkdir()
    first = first_folder / "IMG.JPG"
    second = second_folder / "img.jpg"
    PILImage.new("RGB", (100, 100), color=(255, 0, 0)).save(first, "JPEG")
    PILImage.new("RGB", (100, 100), color=(0, 0, 255)).save(second, "JPEG")
    db = app.state.test_db_session
    session = SessionModel(
        name="duplicate names",
        folder_path=str(tmp_path),
        photo_count=0,
        usable_count=0,
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config", return_value=ingest_cfg), patch(
        "backend.core.config.load_config"
    ) as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path / "processed")
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    images = db.query(ImageModel).filter(ImageModel.session_id == session.id).all()
    assert {image.filepath for image in images} == {str(first), str(second)}
    assert len({image.filename for image in images}) == 2
    assert len({image.thumb_path for image in images}) == 2
    thumbnails = [Path(image.thumb_path) for image in images]
    assert all(thumbnail.is_file() for thumbnail in thumbnails)
    assert len({thumbnail.read_bytes() for thumbnail in thumbnails}) == 2
    # #831: the image id prefixes the thumb basename so case-variant siblings
    # cannot collapse to one file on case-insensitive macOS APFS.
    for image, thumbnail in zip(images, thumbnails, strict=True):
        assert thumbnail.name == f"{image.id}_{image.filename}"


def test_run_marks_empty_folder_as_an_error(tmp_path, setup_test_db):
    """A successfully created session does not silently finish when it has no media."""
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run, get_progress
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(
        name="empty import",
        folder_path=str(tmp_path),
        photo_count=0,
        usable_count=0,
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    (tmp_path / "readme.txt").write_text("not an image")

    with patch(
        "backend.core.config.get_ingest_config",
        return_value={"accepted_extensions": [".jpg"]},
    ):
        _run(session.id, tmp_path, TestSessionLocal)

    progress = get_progress(session.id)
    assert progress["status"] == "error"
    assert progress["error"] == "No importable files found in the selected folder"
    [entry] = _log_entries(db, session.id, "import_error")
    assert "No importable files" in entry.message


# ---------------------------------------------------------------------------
# Fix 4/5: filter_zero_gps skips (0, 0) images; real-coord images still land
# ---------------------------------------------------------------------------

def test_run_filter_zero_gps_skips_zero_coord_image(tmp_path, setup_test_db):
    """When filter_zero_gps=True, images with (lat=0, lon=0) must not be inserted."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="zero-gps-test", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    # Create one (0, 0) GPS image and one valid-coord image.
    _make_gps_jpg(tmp_path, "zero.jpg", lat=0.0, lon=0.0)
    _make_gps_jpg(tmp_path, "valid.jpg", lat=35.0, lon=-80.0)

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": True,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config",
               return_value=ingest_cfg), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    images = db.query(ImageModel).filter(ImageModel.session_id == session.id).all()
    filenames = {img.filename for img in images}
    # (0,0) frame must be absent; valid frame must be present.
    assert "zero.jpg" not in filenames
    assert "valid.jpg" in filenames


def test_run_filter_zero_gps_false_keeps_zero_coord_image(tmp_path, setup_test_db):
    """When filter_zero_gps=False, even (0,0) GPS images must be inserted."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="zero-gps-disabled", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    _make_gps_jpg(tmp_path, "zero.jpg", lat=0.0, lon=0.0)

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config",
               return_value=ingest_cfg), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    images = db.query(ImageModel).filter(ImageModel.session_id == session.id).all()
    filenames = {img.filename for img in images}
    assert "zero.jpg" in filenames


def test_run_filter_zero_gps_keeps_no_gps_images(tmp_path, setup_test_db):
    """filter_zero_gps must NOT skip images that have no GPS at all (lat/lon = None)."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="no-gps-preserved", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    # Image with no GPS EXIF at all (lat/lon will be None after extract_exif).
    _make_no_gps_jpg(tmp_path, "nogps.jpg")

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": True,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config",
               return_value=ingest_cfg), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    images = db.query(ImageModel).filter(ImageModel.session_id == session.id).all()
    filenames = {img.filename for img in images}
    # No-GPS images must still be imported (filter only drops confirmed 0,0 coords).
    assert "nogps.jpg" in filenames


def test_run_creates_footprint_when_longitude_is_zero(tmp_path, setup_test_db):
    from backend.db.models import Footprint
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="zero-lon-footprint", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    _make_gps_jpg(tmp_path, "zero_lon.jpg", lat=35.0, lon=0.0, relative_alt=60.96)

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config", return_value=ingest_cfg), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32631"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    img = db.query(ImageModel).filter(ImageModel.session_id == session.id).one()
    footprint = db.query(Footprint).filter(Footprint.image_id == img.id).one_or_none()
    assert img.longitude == 0.0
    assert footprint is not None
    assert footprint.ground_width_m > 0


def test_run_creates_footprint_when_altitude_is_zero(tmp_path, setup_test_db):
    from backend.db.models import Footprint
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="zero-alt-footprint", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    _make_gps_jpg(tmp_path, "zero_alt.jpg", lat=35.0, lon=-80.0, alt_m=0.0, relative_alt=0.0)

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config", return_value=ingest_cfg), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    img = db.query(ImageModel).filter(ImageModel.session_id == session.id).one()
    footprint = db.query(Footprint).filter(Footprint.image_id == img.id).one_or_none()
    assert img.altitude_m == 0.0
    assert footprint is not None
    # With the 1 m AGL clamp in compute_footprint, zero barometric altitude
    # still produces a small (non-degenerate) footprint.
    assert footprint.ground_width_m > 0


# ---------------------------------------------------------------------------
# Issue #506: one corrupt image must not fail a whole batch
# ---------------------------------------------------------------------------

def test_run_zero_denominator_gps_image_lands_without_gps(tmp_path, setup_test_db):
    """A zero-denominator-GPS image must import (without GPS), not kill the batch."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run, get_progress
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="zero-denom-gps", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    _make_zero_denom_gps_jpg(tmp_path, "corrupt.jpg")
    _make_gps_jpg(tmp_path, "valid.jpg", lat=35.0, lon=-80.0)

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": True,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config", return_value=ingest_cfg), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    images = {img.filename: img for img in
              db.query(ImageModel).filter(ImageModel.session_id == session.id).all()}
    # Batch completes; corrupt image lands with no GPS; valid image keeps its GPS.
    assert get_progress(session.id)["status"] == "done"
    assert "corrupt.jpg" in images
    assert images["corrupt.jpg"].latitude is None
    assert images["corrupt.jpg"].longitude is None
    assert "valid.jpg" in images
    assert images["valid.jpg"].latitude is not None
    # Progress surfaces the skipped counter (0 here: the image landed, wasn't skipped).
    assert get_progress(session.id)["skipped"] == 0


def test_run_extract_failure_skips_image_not_batch(tmp_path, setup_test_db):
    """If extract_exif raises for one image, that image is skipped, batch survives."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.db.models import SessionLogEntry
    from backend.main import app
    from backend.services import ingest_orchestrator
    from backend.services.ingest_orchestrator import _run, get_progress
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="extract-raises", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    _make_gps_jpg(tmp_path, "boom.jpg", lat=35.0, lon=-80.0)
    _make_gps_jpg(tmp_path, "ok.jpg", lat=36.0, lon=-81.0)

    real_extract = ingest_orchestrator.extract_exif

    def flaky_extract(path):
        if path.endswith("boom.jpg"):
            raise RuntimeError("simulated decode failure")
        return real_extract(path)

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config", return_value=ingest_cfg), \
         patch.object(ingest_orchestrator, "extract_exif", side_effect=flaky_extract), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    db.expire_all()
    filenames = {img.filename for img in
                 db.query(ImageModel).filter(ImageModel.session_id == session.id).all()}
    # Batch completes; failing image skipped, good image imported.
    assert get_progress(session.id)["status"] == "done"
    assert get_progress(session.id)["skipped"] == 1
    assert "boom.jpg" not in filenames
    assert "ok.jpg" in filenames
    # Skip is logged with the filename.
    skip_logs = db.query(SessionLogEntry).filter(
        SessionLogEntry.session_id == session.id,
        SessionLogEntry.event_type == "image_skipped",
    ).all()
    assert any("boom.jpg" in (log.message or "") for log in skip_logs)


def test_run_logs_footprint_failure(tmp_path, setup_test_db):
    """A footprint projection failure must be logged, not silently swallowed (#640)."""
    from backend.db.models import Session as SessionModel
    from backend.main import app
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    db = app.state.test_db_session
    session = SessionModel(name="footprint-boom", folder_path=str(tmp_path),
                           photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)

    _make_gps_jpg(tmp_path, "boom.jpg", lat=39.74, lon=-104.99, relative_alt=60.96)

    ingest_cfg = {
        "accepted_extensions": [".jpg", ".jpeg"],
        "filter_zero_gps": False,
        "thumbnail_size_px": 64,
        "thumbnail_jpeg_quality": 75,
    }

    with patch("backend.core.config.get_ingest_config", return_value=ingest_cfg), \
         patch(
             "backend.services.ingest_orchestrator.compute_footprint",
             side_effect=RuntimeError("projection exploded"),
         ), \
         patch("backend.services.ingest_orchestrator.logger") as mock_logger, \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(tmp_path)
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session.id, tmp_path, TestSessionLocal)

    mock_logger.warning.assert_called_once()
    assert "boom.jpg" in mock_logger.warning.call_args.args


# ---------------------------------------------------------------------------
# Issue #943: unreadable images are skipped, and scoring/thumbnail failures
# are recorded instead of leaving a frame flagged 'good'
# ---------------------------------------------------------------------------

_DEFAULT_INGEST_CFG = {
    "accepted_extensions": [".jpg", ".jpeg"],
    "filter_zero_gps": False,
    "thumbnail_size_px": 64,
    "thumbnail_jpeg_quality": 75,
}


def _new_session(name: str, folder: Path):
    from backend.db.models import Session as SessionModel
    from backend.main import app

    db = app.state.test_db_session
    session = SessionModel(name=name, folder_path=str(folder), photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    db.refresh(session)
    return db, session


def _import_folder(session_id: int, folder: Path) -> None:
    from backend.services.ingest_orchestrator import _run
    from tests.conftest import TestSessionLocal

    with patch("backend.core.config.get_ingest_config", return_value=_DEFAULT_INGEST_CFG), \
         patch("backend.core.config.load_config") as mock_load_cfg:
        mock_load_cfg.return_value.processed_dir = str(folder / "processed")
        mock_load_cfg.return_value.thumbnail_size_px = 64
        mock_load_cfg.return_value.fov_horizontal_deg = 83
        mock_load_cfg.return_value.fov_vertical_deg = 53
        mock_load_cfg.return_value.target_crs = "EPSG:32617"
        _run(session_id, folder, TestSessionLocal)


def _log_entries(db, session_id: int, event_type: str) -> list:
    from backend.db.models import SessionLogEntry

    return db.query(SessionLogEntry).filter(
        SessionLogEntry.session_id == session_id,
        SessionLogEntry.event_type == event_type,
    ).all()


def _truncated_jpeg_bytes() -> bytes:
    """A JPEG cut off halfway, like an interrupted copy: the header parses, the data does not."""
    buf = io.BytesIO()
    PILImage.effect_noise((400, 300), 64).convert("RGB").save(buf, "JPEG")
    data = buf.getvalue()
    return data[: len(data) // 2]


def test_run_skips_corrupt_jpg_and_logs_image_skipped(tmp_path, setup_test_db):
    """A .jpg holding random bytes is skipped and logged, never imported as a frame."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.services.ingest_orchestrator import get_progress

    db, session = _new_session("corrupt-jpg", tmp_path)
    (tmp_path / "corrupt.jpg").write_bytes(random.Random(943).randbytes(2048))
    _make_gps_jpg(tmp_path, "valid_1.jpg", lat=35.0, lon=-80.0)
    _make_gps_jpg(tmp_path, "valid_2.jpg", lat=35.001, lon=-80.001)

    _import_folder(session.id, tmp_path)

    db.expire_all()
    filenames = {img.filename for img in
                 db.query(ImageModel).filter(ImageModel.session_id == session.id).all()}
    assert filenames == {"valid_1.jpg", "valid_2.jpg"}
    progress = get_progress(session.id)
    assert progress["status"] == "done"
    assert progress["skipped"] == 1
    skip_logs = _log_entries(db, session.id, "image_skipped")
    assert len(skip_logs) == 1
    assert "corrupt.jpg" in skip_logs[0].message
    stored = db.query(SessionModel).filter(SessionModel.id == session.id).one()
    assert stored.photo_count == 2
    assert "1 skipped" in _log_entries(db, session.id, "import_complete")[0].message


def test_run_skips_truncated_jpg_whose_pixels_do_not_decode(tmp_path, setup_test_db):
    """A cut-short copy opens (its header is intact) but must still be skipped and logged."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel
    from backend.services.ingest_orchestrator import get_progress

    db, session = _new_session("truncated-jpg", tmp_path)
    (tmp_path / "a_truncated.jpg").write_bytes(_truncated_jpeg_bytes())
    _make_gps_jpg(tmp_path, "b_valid.jpg", lat=35.0, lon=-80.0)

    _import_folder(session.id, tmp_path)

    db.expire_all()
    images = db.query(ImageModel).filter(ImageModel.session_id == session.id).all()
    assert [img.filename for img in images] == ["b_valid.jpg"]
    assert images[0].thumb_path is not None
    assert Path(images[0].thumb_path).is_file()
    assert get_progress(session.id)["skipped"] == 1
    skip_logs = _log_entries(db, session.id, "image_skipped")
    assert len(skip_logs) == 1
    assert "a_truncated.jpg" in skip_logs[0].message
    stored = db.query(SessionModel).filter(SessionModel.id == session.id).one()
    assert stored.photo_count == 1


@pytest.mark.parametrize("failing_scorer", ["score_sharpness", "score_brightness"])
def test_run_scoring_failure_stores_frame_unusable_with_quality_failed_entry(
    tmp_path, setup_test_db, failing_scorer
):
    """When scoring raises, the frame is kept but unusable and flagged, never 'good'."""
    from backend.db.models import Image as ImageModel
    from backend.db.models import Session as SessionModel

    db, session = _new_session("scoring-fails", tmp_path)
    _make_gps_jpg(tmp_path, "frame.jpg", lat=35.0, lon=-80.0)

    with patch(
        f"backend.services.ingest_orchestrator.{failing_scorer}",
        side_effect=RuntimeError("scorer exploded"),
    ), patch("backend.services.ingest_orchestrator.logger") as mock_logger:
        _import_folder(session.id, tmp_path)

    db.expire_all()
    img = db.query(ImageModel).filter(ImageModel.session_id == session.id).one()
    assert img.flag != "good"
    assert img.flag == "unscored"
    assert img.usable is False
    assert img.sharpness_score is None
    assert img.brightness_score is None
    failed_logs = _log_entries(db, session.id, "quality_failed")
    assert len(failed_logs) == 1
    assert "frame.jpg" in failed_logs[0].message
    assert "scorer exploded" in failed_logs[0].message
    stored = db.query(SessionModel).filter(SessionModel.id == session.id).one()
    assert stored.photo_count == 1
    assert stored.usable_count == 0
    warning = mock_logger.warning.call_args
    assert warning is not None
    assert "frame.jpg" in warning.args
    assert warning.kwargs.get("exc_info") is True


def test_run_logs_thumbnail_failure(tmp_path, setup_test_db):
    """A thumbnail write failure keeps the frame but is logged, not silently swallowed."""
    from backend.db.models import Image as ImageModel

    db, session = _new_session("thumbnail-fails", tmp_path)
    _make_gps_jpg(tmp_path, "frame.jpg", lat=35.0, lon=-80.0)

    with patch(
        "backend.services.ingest_orchestrator.generate_thumbnail",
        side_effect=OSError("No space left on device"),
    ), patch("backend.services.ingest_orchestrator.logger") as mock_logger:
        _import_folder(session.id, tmp_path)

    db.expire_all()
    img = db.query(ImageModel).filter(ImageModel.session_id == session.id).one()
    assert img.thumb_path is None
    thumb_logs = _log_entries(db, session.id, "thumbnail_failed")
    assert len(thumb_logs) == 1
    assert "frame.jpg" in thumb_logs[0].message
    assert "No space left on device" in thumb_logs[0].message
    warning = mock_logger.warning.call_args
    assert warning is not None
    assert "frame.jpg" in warning.args
    assert warning.kwargs.get("exc_info") is True


def test_failed_import_is_logged_even_when_the_rollback_fails(tmp_path, caplog):
    from unittest.mock import MagicMock

    from backend.services import ingest_orchestrator

    (tmp_path / "a.jpg").write_bytes(b"x")
    db = MagicMock()
    db.rollback.side_effect = RuntimeError("connection lost")

    with patch("backend.core.config.load_config", side_effect=RuntimeError("bad config")):
        ingest_orchestrator._run(987, tmp_path, lambda: db)

    assert ingest_orchestrator.get_progress(987)["status"] == "error"
    assert "bad config" in caplog.text and "connection lost" in caplog.text
    db.close.assert_called_once_with()


def test_import_that_fails_partway_records_what_was_imported(tmp_path, setup_test_db):
    from backend.services import ingest_orchestrator

    db, session = _new_session("fails-partway", tmp_path)
    for name in ("a.jpg", "b.jpg"):
        _make_gps_jpg(tmp_path, name, lat=35.0, lon=-80.0)
    real = ingest_orchestrator._unique_filename

    def fail_on_second(path, *args):
        if path.name == "b.jpg":
            raise RuntimeError("disk went away")
        return real(path, *args)

    with patch.object(ingest_orchestrator, "_unique_filename", fail_on_second):
        _import_folder(session.id, tmp_path)

    db.expire_all()
    assert session.photo_count == 1
    [entry] = _log_entries(db, session.id, "import_error")
    assert "disk went away" in entry.message and entry.photo_count == 1


def test_startup_marks_only_interrupted_imports_as_failed(tmp_path, setup_test_db):
    from backend.db.models import Image as ImageModel
    from backend.db.models import SessionLogEntry
    from backend.services.ingest_orchestrator import fail_interrupted_imports, get_progress
    from tests.conftest import TestSessionLocal

    db, interrupted = _new_session("interrupted", tmp_path)
    _, finished = _new_session("finished with nothing usable", tmp_path)
    for name, usable in (("a.jpg", True), ("b.jpg", False)):
        db.add(ImageModel(
            session_id=interrupted.id, filename=name, filepath=str(tmp_path / name), usable=usable,
        ))
    db.add(SessionLogEntry(session_id=finished.id, event_type="import_complete", photo_count=0))
    db.commit()

    assert fail_interrupted_imports(TestSessionLocal) == 1
    assert fail_interrupted_imports(TestSessionLocal) == 0  # reported once

    db.expire_all()
    assert (interrupted.photo_count, interrupted.usable_count) == (2, 1)
    [entry] = _log_entries(db, interrupted.id, "import_error")
    assert "Photos imported: 2" in entry.message
    assert get_progress(interrupted.id)["status"] == "error"
    assert _log_entries(db, finished.id, "import_error") == []


def test_usable_edit_during_an_import_is_counted(tmp_path, setup_test_db):
    from backend.db.models import Image as ImageModel
    from backend.services import ingest_orchestrator
    from tests.conftest import TestSessionLocal

    db, session = _new_session("edited-midway", tmp_path)
    for name in ("a.jpg", "b.jpg"):
        _make_gps_jpg(tmp_path, name, lat=35.0, lon=-80.0)
    real = ingest_orchestrator._unique_filename

    def edit_before_second(path, *args):
        if path.name == "b.jpg":
            with TestSessionLocal() as other:
                other.query(ImageModel).filter_by(session_id=session.id).update({"usable": True})
                other.commit()
        return real(path, *args)

    with (
        patch.object(ingest_orchestrator, "_unique_filename", edit_before_second),
        patch.object(ingest_orchestrator, "flag_image", return_value="blurry"),
    ):
        _import_folder(session.id, tmp_path)

    db.expire_all()
    assert (session.photo_count, session.usable_count) == (2, 1)


def test_import_records_whether_the_time_zone_is_known(tmp_path, setup_test_db):
    from datetime import UTC, datetime

    from backend.db.models import Image as ImageModel

    db, session = _new_session("zones", tmp_path)
    for name, zone in (("a.jpg", b"-04:00"), ("b.jpg", None), ("c.jpg", None)):
        tags = {piexif.ExifIFD.DateTimeOriginal: b"2025:08:06 18:28:47"} if name != "c.jpg" else {}
        if zone:
            tags[piexif.ExifIFD.OffsetTimeOriginal] = zone
        PILImage.new("RGB", (64, 48)).save(tmp_path / name, exif=piexif.dump({"Exif": tags}))

    _import_folder(session.id, tmp_path)

    rows = db.query(ImageModel).filter_by(session_id=session.id).order_by(ImageModel.filename)
    assert [(r.timestamp, r.timestamp_has_zone) for r in rows] == [
        (datetime(2025, 8, 6, 22, 28, 47, tzinfo=UTC), True),
        (datetime(2025, 8, 6, 18, 28, 47, tzinfo=UTC), False),
        (None, None),
    ]


def test_run_unlistable_folder_ends_as_error(tmp_path, setup_test_db):
    from backend.services import ingest_orchestrator

    db, session = _new_session("unlistable", tmp_path)

    with patch.object(Path, "rglob", side_effect=OSError("denied")):
        _import_folder(session.id, tmp_path)

    reason = "No importable files found in the selected folder"
    assert ingest_orchestrator.get_progress(session.id) == {
        "processed": 0, "total": 0, "skipped": 0, "status": "error", "error": reason,
    }
    [entry] = _log_entries(db, session.id, "import_error")
    assert entry.message == f"{reason}. Photos imported: 0."


def test_run_ignores_files_outside_the_folder_and_repeat_links(tmp_path, setup_test_db):
    from backend.services import ingest_orchestrator

    folder = tmp_path / "shoot"
    folder.mkdir()
    _make_gps_jpg(folder, "a.jpg")
    (folder / "b.jpg").symlink_to(folder / "a.jpg")
    (folder / "c.jpg").symlink_to(_make_gps_jpg(tmp_path, "outside.jpg"))
    _, session = _new_session("links", folder)

    _import_folder(session.id, folder)

    progress = ingest_orchestrator.get_progress(session.id)
    assert (progress["total"], progress["processed"], progress["status"]) == (1, 1, "done")


def test_run_for_a_deleted_session_finishes_without_a_summary(tmp_path, setup_test_db):
    from backend.main import app
    from backend.services import ingest_orchestrator

    # Filtered out as a zero position, so no row needs the missing session.
    _make_gps_jpg(tmp_path, "a.jpg", lat=0.0, lon=0.0)

    with patch.dict(_DEFAULT_INGEST_CFG, filter_zero_gps=True):
        _import_folder(4242, tmp_path)

    assert ingest_orchestrator.get_progress(4242)["status"] == "done"
    assert _log_entries(app.state.test_db_session, 4242, "import_complete") == []


def test_a_sea_level_height_gives_no_footprint_until_a_log_adds_the_flying_height(tmp_path):
    from backend.core.config import load_config
    from backend.services.ingest import extract_exif
    from backend.services.ingest_orchestrator import _image_row, build_footprint

    def row(name, **kwargs):
        path = _make_gps_jpg(tmp_path, name, alt_m=200.0, **kwargs)
        return _image_row(1, path, name, extract_exif(str(path)))

    phone, drone = row("phone.jpg"), row("drone.jpg", relative_alt=60.0)
    cfg = load_config()
    assert (phone.altitude_m, phone.altitude_is_msl) == (200.0, True)
    assert build_footprint(phone, cfg) is None
    assert (drone.altitude_m, drone.altitude_is_msl) == (60.0, False)
    assert build_footprint(drone, cfg).ground_width_m > 0

    phone.altitude_m = phone.synced_altitude_m = 60.0
    assert phone.altitude_is_msl is False
    assert build_footprint(phone, cfg).ground_width_m > 0
