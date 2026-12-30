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
    assert data["warnings"] == report["warnings"]
    assert "score" not in data and "match_density" not in data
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
    assert not any("overlap too little" in warning for warning in report["warnings"])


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


def test_gps_lock_check_comes_from_the_installed_cli_package():
    from drone_video_geotagger import gps_quality

    assert preflight_quality.assess_gps_lock is gps_quality.assess_gps_lock


def _report_for(monkeypatch, usable=3, **overrides):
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

    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    for index in range(usable):
        _add_image(db, session.id, index, timestamp=None)
    return build_preflight_quality_report(session.id, db)


LOW_OVERLAP = preflight_quality._LOW_OVERLAP


@pytest.mark.parametrize(
    ("overrides", "safe", "warnings"),
    [
        ({}, "yes", []),
        ({"usable": 2}, "no", ["A scene needs at least 3"]),
        ({"gps": {"completeness_pct": 89}}, "caution", ["Many photos have no GPS"]),
        ({"gps": {"missing": 1}}, "yes", ["Some photos have no GPS"]),
        ({"gps_lock": {"warnings": ["lock a", "lock b"]}}, "caution", ["lock a", "lock b"]),
        ({"timestamps": {"completeness_pct": 89}}, "yes", ["Many photos do not say when"]),
        ({"timestamps": {"missing": 1}}, "yes", ["Some photos do not say when"]),
        (
            {"timestamps": {"duplicate_frames": 9, "gap_count": 9}},
            "yes", ["Some photos have the same time", "There are gaps in time"],
        ),
        ({"quality": {"blur_pct": 20}}, "caution", ["Many photos are blurry"]),
        ({"quality": {"dark_pct": 10, "bright_pct": 10}}, "caution", ["Many photos are too dark"]),
        ({"quality": {"lighting": {"inconsistent": True}}}, "yes", ["The light changes"]),
        ({"coverage": {"warnings": ["few footprints"]}}, "yes", ["few footprints"]),
        ({"coverage": {"warnings": [LOW_OVERLAP]}}, "caution", [LOW_OVERLAP]),
        # The finding that decides the result comes first.
        (
            {"gps": {"missing": 1}, "timestamps": {"gap_count": 1}, "quality": {"blur_pct": 20}},
            "caution",
            ["Many photos are blurry", "Some photos have no GPS", "There are gaps in time"],
        ),
        (
            {"usable": 0, "gps": {"completeness_pct": 0}, "timestamps": {"completeness_pct": 0}},
            "no",
            ["A scene needs at least 3", "Many photos have no GPS", "Many photos do not say when"],
        ),
    ],
)
def test_the_worst_finding_decides(client, monkeypatch, overrides, safe, warnings):
    report = _report_for(monkeypatch, **overrides)

    assert report["safe_to_reconstruct"] == safe
    assert len(report["warnings"]) == len(warnings)
    assert all(got.startswith(want) for got, want in zip(report["warnings"], warnings, strict=True))
    action = {"yes": "Start a run", "caution": "If the photos look good", "no": "Make at"}[safe]
    assert report["recommended_action"].startswith(action)


def test_a_well_flown_grid_gets_no_overlap_warning(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)
    # 160 photos of 100 x 75 m, with 75 % overlap along the lines and 60 % between them.
    images = [
        Image(
            session_id=session.id, filename=f"{i}.jpg", filepath=f"/tmp/{i}.jpg", usable=True,
            timestamp=t0 + timedelta(seconds=2 * i), latitude=35 + i * 1e-4, longitude=-80.0,
            sharpness_score=250.0, brightness_score=128.0, flag="good",
        )
        for i in range(160)
    ]
    db.add_all(images)
    db.flush()
    for i, image in enumerate(images):
        x, y = (i // 16) * 40.0, (i % 16) * 18.75
        db.add(Footprint(image_id=image.id, geom_wkt=(
            f"POLYGON(({x} {y}, {x + 100} {y}, {x + 100} {y + 75}, {x} {y + 75}, {x} {y}))"
        )))
    db.commit()

    report = build_preflight_quality_report(session.id, db)

    assert report["coverage"]["estimated_overlap_pct"] > 85
    assert (report["safe_to_reconstruct"], report["warnings"]) == ("yes", [])


def test_mixed_kinds_of_height_need_a_check(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    db.add_all([
        Image(
            session_id=session.id, filename=f"{i}.jpg", filepath=f"/tmp/{i}.jpg", usable=True,
            latitude=35.0, longitude=-80.0, altitude_m=50.0, photo_altitude_is_msl=i == 0,
        )
        for i in range(3)
    ])
    db.commit()

    report = client.get(f"/reconstruction/preflight/{session.id}").json()

    assert report["safe_to_reconstruct"] == "caution"
    assert any(warning.startswith("1 of 3 photos only have") for warning in report["warnings"])
