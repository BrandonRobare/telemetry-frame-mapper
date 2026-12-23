from __future__ import annotations

import logging

import pytest

from backend.db.models import Image, SessionFrameSelection
from backend.db.models import Session as SessionModel
from backend.services.session_merge import SessionMergeError, validate_sessions_for_merge


def _make_session(db, name="Test", count=3, *, gps=True):
    s = SessionModel(name=name, folder_path="/tmp/t", photo_count=count, usable_count=count)
    db.add(s)
    db.commit()
    db.refresh(s)
    for i in range(count):
        lat = 35.0 + i * 0.001 if gps else None
        lon = -80.0 if gps else None
        img = Image(
            session_id=s.id,
            filename=f"frame_{i:05d}.jpg",
            filepath=f"/tmp/frame_{i:05d}.jpg",
            usable=True,
            latitude=lat,
            longitude=lon,
            altitude_m=100.0,
        )
        db.add(img)
    db.commit()
    return s


def test_validate_sessions_all_valid(setup_test_db, caplog):
    from backend.main import app
    db = app.state.test_db_session

    s1 = _make_session(db, "Session 1", count=3)
    s2 = _make_session(db, "Session 2", count=3)

    with caplog.at_level(logging.INFO):
        validate_sessions_for_merge([s1.id, s2.id], db)
    assert "Session merge validated: 2 sessions" in caplog.text


def test_validate_sessions_missing(setup_test_db):
    from backend.main import app
    db = app.state.test_db_session

    s1 = _make_session(db, "Session 1", count=3)

    with pytest.raises(SessionMergeError, match="Sessions not found"):
        validate_sessions_for_merge([s1.id, 99999], db)


def test_validate_sessions_no_images(setup_test_db):
    from backend.main import app
    db = app.state.test_db_session

    s1 = _make_session(db, "Session 1", count=3)
    s2 = _make_session(db, "Session 2", count=0)

    with pytest.raises(SessionMergeError, match="has no usable images"):
        validate_sessions_for_merge([s1.id, s2.id], db)


def test_validate_sessions_no_gps(setup_test_db):
    from backend.main import app
    db = app.state.test_db_session

    s1 = _make_session(db, "Session 1", count=3, gps=False)
    s2 = _make_session(db, "Session 2", count=3, gps=False)

    with pytest.raises(SessionMergeError, match="GPS-tagged images"):
        validate_sessions_for_merge([s1.id, s2.id], db)


def test_validate_sessions_far_apart(setup_test_db):
    from backend.main import app
    db = app.state.test_db_session

    s1 = _make_session(db, "Session 1", count=3)  # lat ~35.0
    # Make session 2's images far away (>10km)
    db.add(Image(
        session_id=2,
        filename="far.jpg",
        filepath="/tmp/far.jpg",
        usable=True,
        latitude=35.2,   # ~22 km away
        longitude=-80.1,
        altitude_m=100.0,
    ))
    s2 = SessionModel(name="Session 2", folder_path="/tmp/f", photo_count=1, usable_count=1)
    db.add(s2)
    db.commit()
    db.refresh(s2)
    # Also add a first image for the session to have GPS data
    db.add(Image(
        session_id=s2.id,
        filename="frame_00000.jpg",
        filepath="/tmp/frame_00000.jpg",
        usable=True,
        latitude=35.2,
        longitude=-80.1,
        altitude_m=100.0,
    ))
    db.commit()

    with pytest.raises(SessionMergeError, match="No geographic overlap"):
        validate_sessions_for_merge([s1.id, s2.id], db)


def test_validate_sessions_with_frame_selection(setup_test_db):
    from backend.main import app
    db = app.state.test_db_session

    s1 = _make_session(db, "Session 1", count=5)
    s2 = _make_session(db, "Session 2", count=5)

    # Select an unusable image while other usable images remain. Validation
    # must respect the selection instead of falling back to those other frames.
    s1_image = db.query(Image).filter(Image.session_id == s1.id).first()
    s1_image.usable = False
    db.add(SessionFrameSelection(session_id=s1.id, image_id=s1_image.id))
    db.commit()

    with pytest.raises(SessionMergeError, match="has no usable images"):
        validate_sessions_for_merge([s1.id, s2.id], db)
