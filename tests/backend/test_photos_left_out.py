"""Photos that a run drops, before it starts and after it ends (#1208)."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from backend.db.models import Image, Reconstruction, ReconstructionFrame, SessionFrameSelection
from backend.db.models import Session as SessionModel
from backend.services.colmap_io import workspace_image_name
from backend.services.reconstruction import colmap
from backend.services.reconstruction.diagnostics import (
    build_reconstruction_diagnostics,
    sessions_left_out,
)


def _photo(name, width, height, session_id=1):
    return SimpleNamespace(session_id=session_id, filename=name, width=width, height=height)


@pytest.fixture()
def db(client):
    from backend.main import app

    return app.state.test_db_session


def _session(db, name, sizes):
    session = SessionModel(name=name, photo_count=len(sizes), usable_count=len(sizes))
    db.add(session)
    db.flush()
    images = [
        Image(
            session_id=session.id, filename=f"DJI_{i:04d}.JPG", filepath=f"/{name}/{i}.JPG",
            usable=True, width=width, height=height,
        )
        for i, (width, height) in enumerate(sizes)
    ]
    db.add_all(images)
    db.commit()
    return session, images


def _run(db, sessions, images, colmap_dir, placed, **kwargs):
    rec = Reconstruction(
        session_id=sessions[0].id, preset="quick", status="complete", frames_used=len(images),
        colmap_dir=str(colmap_dir),
        source_session_ids=json.dumps([s.id for s in sessions]) if len(sessions) > 1 else None,
        **kwargs,
    )
    db.add(rec)
    db.flush()
    db.add_all([
        ReconstructionFrame(
            reconstruction_id=rec.id, image_id=img.id,
            colmap_error_px=0.5 if img in placed else None,
        )
        for img in images
    ])
    db.commit()
    sparse = colmap_dir / "sparse" / "0"
    sparse.mkdir(parents=True)
    (sparse / "images.txt").write_text("".join(
        f"{i + 1} 1 0 0 0 0 0 0 1 {workspace_image_name(img.session_id, img.filename)}\n\n"
        for i, img in enumerate(placed)
    ))
    return rec


def test_the_first_photo_by_name_sets_the_size(monkeypatch):
    # What COLMAP 4.2.1 does: capitals sort first, and the first photo wins over the majority.
    photos = [_photo("b.jpg", 400, 300), _photo("c.jpg", 400, 300), _photo("A.jpg", 300, 400)]
    left_out, kept = colmap.photos_of_another_size(photos)
    assert (left_out, kept.filename) == (2, "A.jpg")
    assert colmap.photos_of_another_size(photos[:2])[0] == 0
    assert colmap.photos_of_another_size([_photo("a.jpg", None, None)]) == (0, None)

    monkeypatch.setattr(colmap, "get_reconstruction_config", lambda: {"single_camera": False})
    assert colmap.photos_of_another_size(photos) == (0, None)


def test_a_remote_worker_is_not_spoken_for(monkeypatch):
    monkeypatch.setattr(colmap, "get_remote_worker_config", lambda: {"enabled": True})
    photos = [_photo("a.jpg", 400, 300), _photo("b.jpg", 300, 400)]
    assert colmap.photos_of_another_size(photos) == (0, None)


def test_the_count_before_start_covers_the_photos_of_that_run(client, db):
    june, photos = _session(db, "June", [(4000, 3000)] * 3 + [(3000, 4000)] * 2)
    july, _ = _session(db, "July", [(1920, 1080)] * 4)

    def sizes(*ids):
        return client.get("/reconstruction/photo-sizes", params={"session_ids": ids}).json()

    assert sizes(june.id) == {
        "total": 5, "left_out": 2,
        "kept_filename": "DJI_0000.JPG", "kept_width": 4000, "kept_height": 3000,
    }
    assert (sizes(june.id, july.id)["total"], sizes(june.id, july.id)["left_out"]) == (9, 6)
    report = client.get(f"/reconstruction/preflight/{june.id}").json()
    assert "Photos have different sizes; a run uses only one of them" in report["warnings"]

    db.add_all(
        SessionFrameSelection(session_id=june.id, image_id=img.id) for img in photos[:4]
    )
    db.commit()
    assert (sizes(june.id)["total"], sizes(june.id)["left_out"]) == (4, 1)
    assert client.get("/reconstruction/photo-sizes").status_code == 422


def test_a_merge_says_what_each_session_lost(client, db, tmp_path):
    june, a = _session(db, "June", [(4000, 3000)] * 10)
    july, b = _session(db, "July", [(4000, 3000)] * 3)
    rec = _run(db, [june, july], a + b, tmp_path, a[:2] + a[6:9])

    result = client.get(f"/reconstruction/{rec.id}/diagnostics").json()

    assert result["sessions"] == [
        {
            "session_id": june.id, "name": "June", "total": 10, "placed": 5,
            "longest_gap": {"count": 4, "first": "DJI_0002.JPG", "last": "DJI_0005.JPG"},
        },
        {
            "session_id": july.id, "name": "July", "total": 3, "placed": 0,
            "longest_gap": {"count": 3, "first": "DJI_0000.JPG", "last": "DJI_0002.JPG"},
        },
    ]
    assert [job["sessions_left_out"] for job in client.get("/jobs/").json()] == [[july.id]]


def test_a_run_without_stored_errors_makes_no_claim_about_its_sessions(db, tmp_path):
    june, a = _session(db, "June", [(4000, 3000)])
    july, b = _session(db, "July", [(4000, 3000)])
    unknown = _run(db, [june, july], a + b, tmp_path / "remote", [])
    whole = _run(db, [june, july], a + b, tmp_path / "whole", a + b)
    assert sessions_left_out(db, [unknown, whole]) == {whole.id: []}


@pytest.mark.parametrize("recorded", [2, None])
def test_a_deleted_colmap_folder_is_not_zero_placed(client, db, tmp_path, recorded):
    june, a = _session(db, "June", [(4000, 3000)] * 3)
    rec = _run(db, [june], a, tmp_path / "gone", a[:2], frames_registered=recorded)
    rec.colmap_dir = str(tmp_path / "deleted")
    db.commit()

    result = client.get(f"/reconstruction/{rec.id}/diagnostics").json()

    assert result["model_found"] is False
    assert result["summary"]["registered_count"] == recorded
    assert result["sessions"] == result["unregistered_images"] == result["suggestions"] == []
    counts = client.get(f"/reconstruction/{rec.id}/quality-scorecard").json()["frame_counts"]
    assert counts["frames_registered"] == recorded
    assert build_reconstruction_diagnostics(db, rec)["summary"]["frames_used"] == 3
