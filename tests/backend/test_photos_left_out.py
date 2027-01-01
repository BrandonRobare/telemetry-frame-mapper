"""Photos that a run drops, before it starts and after it ends (#1208)."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from backend.db.models import Image, Reconstruction, ReconstructionFrame, SessionFrameSelection
from backend.db.models import Session as SessionModel
from backend.routers.reconstruction import runs
from backend.services.colmap_io import workspace_image_name
from backend.services.reconstruction import colmap, pipeline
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
        "total": 5, "image_ids": [img.id for img in photos], "left_out": 2,
        "kept_filename": "DJI_0000.JPG", "kept_width": 4000, "kept_height": 3000,
        "memory_short": None,
    }
    assert (sizes(june.id, july.id)["total"], sizes(june.id, july.id)["left_out"]) == (9, 6)
    report = client.get(f"/reconstruction/preflight/{june.id}").json()
    assert any(w.startswith("The photos have different sizes.") for w in report["warnings"])

    db.add_all(
        SessionFrameSelection(session_id=june.id, image_id=img.id) for img in photos[:4]
    )
    db.commit()
    assert (sizes(june.id)["total"], sizes(june.id)["left_out"]) == (4, 1)
    assert sizes(june.id)["image_ids"] == [img.id for img in photos[:4]]
    assert client.get("/reconstruction/photo-sizes").status_code == 422


@pytest.mark.parametrize(
    ("kind", "preset", "expected"),
    [
        # 100 of the 110 photos are trained: 100 x 12 MP / 4 x 50 bytes = 14.0 GB of 16.
        ("metal", "full", {"needed_gb": 14.0, "total_gb": 16.0}),
        ("metal", "quick", None),
        ("cuda", "full", None),
    ],
)
def test_pictures_that_will_not_fit_in_memory(client, db, monkeypatch, kind, preset, expected):
    session, _ = _session(db, "June", [(4000, 3000)] * 100 + [(3000, 4000)] * 10)
    trainer = SimpleNamespace(is_available=lambda: True)
    monkeypatch.setattr(pipeline, "get_training_backend", lambda: trainer)
    monkeypatch.setattr(pipeline.accelerator, "detect", lambda: SimpleNamespace(kind=kind))
    monkeypatch.setattr(runs.psutil, "virtual_memory", lambda: SimpleNamespace(total=16 * 1024**3))

    def short():
        params = {"session_ids": [session.id], "preset": preset}
        return client.get("/reconstruction/photo-sizes", params=params).json()["memory_short"]

    assert short() == expected
    monkeypatch.setattr(trainer, "is_available", lambda: False)
    assert short() is None
    monkeypatch.setattr(trainer, "is_available", lambda: True)
    monkeypatch.setattr(pipeline, "get_remote_worker_config", lambda: {"enabled": True})
    assert short() is None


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


def test_a_file_name_with_a_space_counts_as_placed(client, db, tmp_path):
    from backend.services.colmap_io import read_images_txt
    from backend.services.reconstruction.diagnostics import _store_reprojection_errors

    june, a = _session(db, "June", [(4000, 3000)] * 2)
    a[0].filename = "IMG_0001 2.jpg"
    rec = _run(db, [june], a, tmp_path, a)
    sparse = tmp_path / "sparse" / "0"
    (sparse / "points3D.txt").write_text("7 0 0 0 9 9 9 0.25 1 0\n")
    name = f"{june.id}_IMG_0001 2.jpg"
    (sparse / "images.txt").write_text(f"1 1 0 0 0 0 0 0 1 {name}\n10 20 7\n")

    _store_reprojection_errors(db, rec.id, tmp_path)

    result = client.get(f"/reconstruction/{rec.id}/diagnostics").json()
    assert [img["filename"] for img in result["registered_images"]] == ["IMG_0001 2.jpg"]
    assert result["registered_images"][0]["colmap_error_px"] == 0.25
    assert [img.name for img in read_images_txt(sparse / "images.txt")] == [name]


def test_a_whole_merge_stays_complete_when_its_session_ids_no_longer_match(client, db, tmp_path):
    """A source session was deleted, or the run was restored under a new session id."""
    june, a = _session(db, "June", [(4000, 3000)] * 2)
    rec = _run(db, [june], a, tmp_path, a)
    rec.source_session_ids = json.dumps([june.id + 50, june.id + 51])
    db.commit()

    assert client.get("/jobs/").json()[0]["sessions_left_out"] == []
    sessions = client.get(f"/reconstruction/{rec.id}/diagnostics").json()["sessions"]
    assert [(s["name"], s["placed"]) for s in sessions] == [("June", 2)]
