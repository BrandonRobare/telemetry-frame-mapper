from __future__ import annotations

from datetime import datetime, timedelta

import pytest

from backend.db.models import Footprint, Image
from backend.db.models import Session as SessionModel
from backend.services import preflight_quality
from backend.services.preflight_quality import build_preflight_quality_report


def _make_session(db):
    session = SessionModel(
        name="Preflight", folder_path="/tmp/preflight", photo_count=0, usable_count=0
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
        filepath=f"/tmp/frame_{index:04d}.jpg",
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


def test_preflight_report_flags_missing_gps_duplicate_timestamps_and_gaps(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)
    _add_image(db, session.id, 0, timestamp=t0, latitude=35.0, sharpness=20.0, flag="blurry")
    _add_image(db, session.id, 1, timestamp=t0, latitude=35.001)
    _add_image(db, session.id, 2, timestamp=t0 + timedelta(seconds=1), latitude=None, flag="no_gps")
    _add_image(
        db, session.id, 3, timestamp=t0 + timedelta(seconds=20), brightness=245.0, flag="bright"
    )
    _add_image(db, session.id, 4, timestamp=None, latitude=35.004)

    report = build_preflight_quality_report(session.id, db)

    assert report["total_frames"] == 5
    assert report["usable_frames"] == 5
    assert report["gps"]["missing"] == 1
    assert report["timestamps"]["missing"] == 1
    assert report["timestamps"]["duplicate_groups"] == 1
    assert report["timestamps"]["gap_count"] == 1
    assert report["quality"]["blur_count"] == 1
    assert report["quality"]["bright_count"] == 1
    assert report["safe_to_reconstruct"] in {"caution", "no"}
    assert report["recommended_action"]

    resp = client.get(f"/reconstruction/preflight/{session.id}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["score"] == report["score"]
    assert data["quality"]["brightness_histogram"]


def test_preflight_report_estimates_overlap_from_footprints(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)
    images = [
        _add_image(db, session.id, index, timestamp=t0 + timedelta(seconds=index))
        for index in range(3)
    ]
    polygons = [
        "POLYGON((0 0, 2 0, 2 2, 0 2, 0 0))",
        "POLYGON((1 0, 3 0, 3 2, 1 2, 1 0))",
        "POLYGON((2 0, 4 0, 4 2, 2 2, 2 0))",
    ]
    for image, polygon in zip(images, polygons, strict=True):
        db.add(Footprint(image_id=image.id, geom_wkt=polygon))
    db.commit()

    report = build_preflight_quality_report(session.id, db)

    assert report["coverage"]["footprint_count"] == 3
    assert report["coverage"]["estimated_overlap_pct"] == 33.3
    assert not any("Low estimated overlap" in warning for warning in report["warnings"])


def test_preflight_report_404_for_missing_session(client):
    resp = client.get("/reconstruction/preflight/999999")
    assert resp.status_code == 404


def test_preflight_report_flags_frozen_gps_coordinates(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)
    for index in range(12):
        _add_image(
            db,
            session.id,
            index,
            timestamp=t0 + timedelta(seconds=index),
            latitude=35.0,
            longitude=-80.0,
        )

    report = build_preflight_quality_report(session.id, db)

    assert report["gps_lock"]["longest_frozen_run"] == 12
    assert any("frozen" in warning for warning in report["warnings"])
    assert any("frozen" in warning for warning in report["gps_lock"]["warnings"])


def test_preflight_report_flags_implausible_gps_jump(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)
    for index in range(4):
        _add_image(
            db,
            session.id,
            index,
            timestamp=t0 + timedelta(seconds=index),
            latitude=35.0 + index * 0.0001,
            longitude=-80.0,
        )
    # ~1.1 km jump one second after the previous frame (~1113 m/s).
    _add_image(
        db,
        session.id,
        4,
        timestamp=t0 + timedelta(seconds=4),
        latitude=35.0 + 3 * 0.0001 + 0.01,
        longitude=-80.0,
    )

    report = build_preflight_quality_report(session.id, db)

    assert report["gps_lock"]["jump_count"] == 1
    assert any("jump" in warning for warning in report["warnings"])


def test_preflight_report_clean_track_has_no_gps_lock_warnings(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)
    for index in range(12):
        _add_image(
            db,
            session.id,
            index,
            timestamp=t0 + timedelta(seconds=index),
            latitude=35.0 + index * 0.0001,
            longitude=-80.0,
        )

    report = build_preflight_quality_report(session.id, db)

    assert report["gps_lock"]["warnings"] == []
    assert report["gps_lock"]["jump_count"] == 0
    assert report["gps_lock"]["longest_frozen_run"] < 10


def test_unreadable_footprint_is_logged_and_left_out(client, caplog):
    from backend.main import app
    from backend.services.preflight_quality import _coverage_quality

    db = app.state.test_db_session
    session = _make_session(db)
    image = Image(session_id=session.id, filename="a.jpg", filepath="/tmp/a.jpg", usable=True)
    db.add(image)
    db.flush()
    db.add(Footprint(image_id=image.id, geom_wkt="POLYGON((broken"))
    db.commit()

    assert _coverage_quality(db, [image])["footprint_count"] == 0
    assert "Skipping unreadable footprint" in caplog.text and "Traceback" in caplog.text


def test_failed_image_match_is_logged_and_does_not_stop_the_report(monkeypatch, caplog):
    import cv2

    from backend.services.preflight_quality import _match_density_diagnostics

    def fail(*_args):
        raise cv2.error("bad pixels")

    monkeypatch.setattr(cv2, "imread", fail)
    images = [Image(filename=n, filepath=f"/tmp/{n}", usable=True) for n in ("a.jpg", "b.jpg")]

    assert _match_density_diagnostics(images) is None
    assert "bad pixels" in caplog.text


def test_gps_lock_check_comes_from_the_installed_cli_package():
    from drone_video_geotagger import gps_quality

    assert preflight_quality.assess_gps_lock is gps_quality.assess_gps_lock


def _report_for(monkeypatch, usable=3, density=None, **overrides):
    parts = {
        "gps": {"completeness_pct": 100, "missing": 0},
        "gps_lock": {"warnings": []},
        "timestamps": {
            "completeness_pct": 100, "missing": 0, "duplicate_frames": 0,
            "duplicate_groups": 0, "gap_count": 0,
        },
        "quality": {
            "blur_pct": 0, "dark_pct": 0, "bright_pct": 0, "lighting": {"inconsistent": False},
        },
        "coverage": {"warnings": []},
    }
    for key, value in overrides.items():
        parts[key] = {**parts[key], **value}
    for helper, key in (
        ("_gps_quality", "gps"),
        ("_gps_lock_quality", "gps_lock"),
        ("_timestamp_quality", "timestamps"),
        ("_image_quality", "quality"),
    ):
        monkeypatch.setattr(preflight_quality, helper, lambda _i, k=key: parts[k])
    monkeypatch.setattr(preflight_quality, "_coverage_quality", lambda _d, _i: parts["coverage"])
    monkeypatch.setattr(preflight_quality, "_match_density_diagnostics", lambda _i: density)

    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    for index in range(usable):
        _add_image(db, session.id, index, timestamp=None)
    return build_preflight_quality_report(session.id, db)


@pytest.mark.parametrize(
    ("overrides", "score", "safe", "warnings"),
    [
        ({}, 100, "yes", []),
        ({"usable": 2}, 55, "no", ["At least 3"]),
        ({"gps": {"completeness_pct": 89}}, 75, "caution", ["GPS completeness"]),
        ({"gps": {"missing": 1}}, 90, "yes", ["Some usable frames are missing GPS"]),
        ({"gps_lock": {"warnings": ["lock a", "lock b"]}}, 80, "yes", ["lock a", "lock b"]),
        ({"timestamps": {"completeness_pct": 89}}, 80, "yes", ["Timestamp completeness"]),
        ({"timestamps": {"missing": 1}}, 92, "yes", ["Some usable frames are missing time"]),
        (
            {"timestamps": {"duplicate_frames": 9, "duplicate_groups": 9, "gap_count": 9}},
            65, "caution", ["Duplicate timestamps", "Timestamp gaps"],
        ),
        ({"quality": {"blur_pct": 20}}, 85, "yes", ["Many frames are below"]),
        ({"quality": {"dark_pct": 10, "bright_pct": 10}}, 88, "yes", ["Exposure issues"]),
        ({"quality": {"lighting": {"inconsistent": True}}}, 90, "yes", ["Lighting varies"]),
        ({"coverage": {"warnings": ["thin"]}}, 88, "yes", ["thin"]),
        ({"density": {"weak_ratio": 1.0}}, 85, "yes", ["Weak-texture"]),
        (
            {
                "usable": 0,
                "gps": {"completeness_pct": 0},
                "gps_lock": {"warnings": ["lock"]},
                "timestamps": {"completeness_pct": 0},
                "coverage": {"warnings": ["thin"]},
            },
            0, "no", ["At least 3", "GPS completeness", "lock", "Timestamp completeness", "thin"],
        ),
    ],
)
def test_preflight_scoring_rules(client, monkeypatch, overrides, score, safe, warnings):
    report = _report_for(monkeypatch, **overrides)

    assert (report["score"], report["safe_to_reconstruct"]) == (score, safe)
    assert len(report["warnings"]) == len(warnings)
    assert all(got.startswith(want) for got, want in zip(report["warnings"], warnings, strict=True))
    action = {"yes": "Start reconstruction", "caution": "Review warnings", "no": "Fix GPS"}[safe]
    assert report["recommended_action"].startswith(action)
