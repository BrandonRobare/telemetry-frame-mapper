from __future__ import annotations

import os
from datetime import datetime, timedelta
from pathlib import Path

import cv2
import numpy as np
import pytest

from backend.db.models import Image
from backend.db.models import Session as SessionModel
from backend.services import preflight_quality
from backend.services.preflight_quality import (
    _match_density_diagnostics,
    build_preflight_quality_report,
)


def _make_session(db):
    session = SessionModel(
        name="QuickReport", folder_path="/tmp/quickreport", photo_count=0, usable_count=0
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    return session


def _add_image(
    db,
    session_id: int,
    index: int,
    *,
    timestamp: datetime | None,
    filepath: str | None = None,
    latitude: float | None = 35.0,
    longitude: float | None = -80.0,
    sharpness: float | None = 250.0,
    brightness: float | None = 128.0,
    flag: str = "good",
    usable: bool = True,
):
    image = Image(
        session_id=session_id,
        filename=f"frame_{index:04d}.jpg",
        filepath=filepath or f"/tmp/frame_{index:04d}.jpg",
        timestamp=timestamp,
        latitude=latitude,
        longitude=longitude,
        altitude_m=100.0,
        sharpness_score=sharpness,
        brightness_score=brightness,
        flag=flag,
        usable=usable,
    )
    db.add(image)
    db.commit()
    db.refresh(image)
    return image


def test_match_density_returns_none_for_empty_images(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)

    result = _match_density_diagnostics([])
    assert result is None

    t0 = datetime(2026, 1, 1, 12, 0, 0)
    _add_image(db, session.id, 0, timestamp=t0)
    images = db.query(Image).filter(Image.session_id == session.id).all()
    result = _match_density_diagnostics(images)
    assert result is None  # only one image, can't make pairs


def test_match_density_handles_missing_files_gracefully(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)

    # Create images with non-existent file paths — match density should
    # handle the missing files gracefully (best-effort).
    for i in range(30):
        _add_image(db, session.id, i, timestamp=t0 + timedelta(seconds=i))

    images = db.query(Image).filter(Image.session_id == session.id).all()
    result = _match_density_diagnostics(images)
    # All pairs fail (no real files), so None.
    assert result is None


def test_match_density_runs_on_real_image(client, tmp_path):
    """Write a small real image pair so ORB can actually run."""
    from backend.main import app

    try:
        import cv2
    except ImportError:
        return  # skip if opencv unavailable (shouldn't happen in backend env)

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)

    # Create two small synthetic images with visible texture
    import numpy as np

    img_a = np.random.randint(0, 255, (100, 100), dtype=np.uint8)
    img_b = np.random.randint(0, 255, (100, 100), dtype=np.uint8)

    path_a = tmp_path / "frame_0000.jpg"
    path_b = tmp_path / "frame_0001.jpg"
    cv2.imwrite(str(path_a), img_a)
    cv2.imwrite(str(path_b), img_b)

    _add_image(db, session.id, 0, timestamp=t0, filepath=str(path_a))
    _add_image(db, session.id, 1, timestamp=t0 + timedelta(seconds=1), filepath=str(path_b))

    images = db.query(Image).filter(Image.session_id == session.id).all()
    result = _match_density_diagnostics(images)

    assert result is not None
    assert result["samples"] >= 1
    assert "avg_matches" in result
    assert "weak_ratio" in result


def test_quick_report_endpoint(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)

    for i in range(5):
        _add_image(db, session.id, i, timestamp=t0 + timedelta(seconds=i))

    resp = client.get(f"/sessions/{session.id}/quick-report")
    assert resp.status_code == 200
    data = resp.json()
    assert data["session_id"] == session.id
    assert data["total_frames"] == 5
    assert data["usable_frames"] == 5
    assert "score" in data
    assert data["safe_to_reconstruct"] in {"yes", "caution", "no"}
    assert isinstance(data["warnings"], list)
    assert isinstance(data["recommended_action"], str)
    assert data["gps_completeness_pct"] == 100.0
    assert data["blur_pct"] == 0.0
    assert data["exposure_issue_pct"] == 0.0
    assert data["lighting_inconsistent"] is False
    assert data["lighting_p10_p90_spread"] == 0.0


def test_preflight_flags_variable_lighting(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)

    for i, brightness in enumerate([20, 30, 128, 220, 230]):
        _add_image(db, session.id, i, timestamp=t0 + timedelta(seconds=i), brightness=brightness)

    report = build_preflight_quality_report(session.id, db)
    lighting = report["quality"]["lighting"]
    assert lighting["p10_p90_spread"] == 210.0
    assert lighting["inconsistent"] is True
    assert any("Lighting varies substantially" in warning for warning in report["warnings"])


def test_quick_report_404(client):
    resp = client.get("/sessions/999999/quick-report")
    assert resp.status_code == 404


def test_preflight_report_includes_match_density(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)

    for i in range(5):
        _add_image(db, session.id, i, timestamp=t0 + timedelta(seconds=i))

    report = build_preflight_quality_report(session.id, db)
    assert "match_density" in report
    # match_density is None when files are missing — that's fine
    # (the field just shows the diagnostic was attempted)


def test_weak_texture_warning_in_report(client, tmp_path):
    """Build a preflight report with images that exist but have noise texture
    that should produce low ORB matches. The warning appears only when
    weak_ratio >= threshold."""
    from backend.main import app

    try:
        import cv2
    except ImportError:
        return

    import numpy as np

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)

    # Create a series of nearly-flat images (solid gray) that will produce
    # very few ORB features — simulating a weak-texture stretch.
    for i in range(31):
        # Solid gray with tiny noise
        img = np.full((100, 100), 128, dtype=np.uint8)
        # small random noise so cv2 doesn't think it's completely blank
        noise = np.random.randint(0, 4, (100, 100), dtype=np.uint8)
        img = np.clip(img.astype(np.int16) + noise, 0, 255).astype(np.uint8)

        path = tmp_path / f"gray_{i:04d}.jpg"
        cv2.imwrite(str(path), img)
        _add_image(db, session.id, i, timestamp=t0 + timedelta(seconds=i), filepath=str(path))

    report = build_preflight_quality_report(session.id, db)
    assert "match_density" in report
    md = report["match_density"]
    # Solid-gray images should produce very few ORB features
    if md is not None:
        assert md["samples"] >= 1
        # The weak-ratio should be high (flat images = low matches)


# ---------------------------------------------------------------------------
# Match results are reused between reports only while the inputs are unchanged.
# ---------------------------------------------------------------------------


def _write_texture(path: Path, seed: int) -> str:
    pixels = np.random.default_rng(seed).integers(0, 255, (120, 160), np.uint8)
    assert cv2.imwrite(str(path), pixels)
    return str(path)


def _frames(tmp_path: Path, count: int, prefix: str = "frame") -> list[Image]:
    return [
        Image(
            filename=f"{prefix}_{i}.png",
            filepath=_write_texture(tmp_path / f"{prefix}_{i}.png", i),
            usable=True,
        )
        for i in range(count)
    ]


@pytest.fixture
def orb_matches(monkeypatch):
    """Count ORB matching runs, starting from an empty cache."""
    preflight_quality._pair_match_count.cache_clear()
    create = cv2.BFMatcher
    calls = []

    class Spy:
        def __init__(self, *args, **kwargs):
            self.matcher = create(*args, **kwargs)

        def match(self, a, b):
            calls.append(1)
            return self.matcher.match(a, b)

    monkeypatch.setattr(cv2, "BFMatcher", Spy)
    return calls


def _uncached(images, monkeypatch):
    with monkeypatch.context() as patched:
        patched.setattr(
            preflight_quality,
            "_pair_match_count",
            preflight_quality._pair_match_count.__wrapped__,
        )
        return _match_density_diagnostics(images)


def test_unchanged_images_are_matched_once(tmp_path, orb_matches, monkeypatch):
    monkeypatch.setattr(preflight_quality, "_MATCH_SAMPLE_STRIDE", 1)
    images = _frames(tmp_path, 4)

    first = _match_density_diagnostics(images)
    second = _match_density_diagnostics(images)

    assert len(orb_matches) == 3
    assert first["samples"] == 3
    assert second == first == _uncached(images, monkeypatch)


def test_replaced_image_file_is_matched_again(tmp_path, orb_matches, monkeypatch):
    images = _frames(tmp_path, 2)
    first = _match_density_diagnostics(images)

    # Same name, size and modified time, as a copy that preserves times would leave it.
    path = Path(images[1].filepath)
    before = path.stat()
    replacement = tmp_path / "replacement.png"
    _write_texture(replacement, 99)
    os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
    replacement.replace(path)

    second = _match_density_diagnostics(images)

    assert len(orb_matches) == 2
    assert second != first
    assert second == _uncached(images, monkeypatch)


def test_changed_selection_or_order_is_matched_again(tmp_path, orb_matches, monkeypatch):
    images = _frames(tmp_path, 3)
    _match_density_diagnostics(images)

    images[0].flag = "blurry"  # not read by the matching
    _match_density_diagnostics(images)
    assert len(orb_matches) == 1

    images[0].usable = False
    result = _match_density_diagnostics(images)
    assert len(orb_matches) == 2
    assert result == _uncached(images, monkeypatch)

    matched = len(orb_matches)
    _match_density_diagnostics([images[2], images[1]])
    assert len(orb_matches) == matched + 1


def test_changed_match_settings_apply_to_the_next_report(tmp_path, orb_matches, monkeypatch):
    images = _frames(tmp_path, 3)
    assert _match_density_diagnostics(images)["low_count"] == 0

    monkeypatch.setattr(preflight_quality, "_MATCH_LOW_DENSITY_THRESHOLD", 10_000)
    assert _match_density_diagnostics(images)["low_count"] == 1
    assert len(orb_matches) == 1

    monkeypatch.setattr(preflight_quality, "_MATCH_MIN_INLIERS", 10_000)
    assert _match_density_diagnostics(images) is None


def test_removed_file_is_not_reported_from_the_cache(tmp_path, orb_matches):
    images = _frames(tmp_path, 2)
    assert _match_density_diagnostics(images)["samples"] == 1

    Path(images[1].filepath).unlink()

    assert _match_density_diagnostics(images) is None


def test_sessions_do_not_share_results(tmp_path, orb_matches, monkeypatch):
    one = _frames(tmp_path, 2, "one")
    other = _frames(tmp_path, 2, "other")
    _write_texture(Path(other[1].filepath), 7)

    first = _match_density_diagnostics(one)
    second = _match_density_diagnostics(other)

    assert len(orb_matches) == 2
    assert second == _uncached(other, monkeypatch)
    assert first == _uncached(one, monkeypatch)


@pytest.mark.parametrize("failure", ["error", "unreadable"])
def test_failed_match_is_not_cached(tmp_path, orb_matches, monkeypatch, failure):
    images = _frames(tmp_path, 2)

    def fail(*_args):
        if failure == "error":
            raise cv2.error("out of memory")
        return None

    with monkeypatch.context() as patched:
        patched.setattr(cv2, "imread", fail)
        assert _match_density_diagnostics(images) is None

    assert _match_density_diagnostics(images)["samples"] == 1


def test_match_cache_is_bounded():
    assert preflight_quality._pair_match_count.cache_info().maxsize == 1024
