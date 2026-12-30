from __future__ import annotations

from datetime import datetime, timedelta

from backend.db.models import Image
from backend.db.models import Session as SessionModel
from backend.services.preflight_quality import build_preflight_quality_report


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


def test_quick_report_endpoint(client):
    from backend.main import app

    db = app.state.test_db_session
    session = _make_session(db)
    t0 = datetime(2026, 1, 1, 12, 0, 0)

    for i in range(5):
        _add_image(db, session.id, i, timestamp=t0 + timedelta(seconds=i))
    _add_image(db, session.id, 5, timestamp=t0, flag="blurry", usable=False)

    resp = client.get(f"/sessions/{session.id}/quick-report")
    assert resp.status_code == 200
    data = resp.json()
    assert data["session_id"] == session.id
    assert data["total_frames"] == 6
    assert data["usable_frames"] == 5
    assert data["blurry_frames"] == 1
    assert not [key for key in data if key == "score" or key.startswith("match_")]
    assert data["safe_to_reconstruct"] == "yes"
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
    assert any("The light changes" in warning for warning in report["warnings"])


def test_quick_report_404(client):
    resp = client.get("/sessions/999999/quick-report")
    assert resp.status_code == 404
