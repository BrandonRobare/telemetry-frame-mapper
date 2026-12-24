"""A failed run keeps its log and can be started again with the same photos (#1137)."""

from __future__ import annotations

import json
import zipfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path

import pytest

from backend.core.config import get_config
from backend.db.models import (
    Image,
    JobQueueEntry,
    Reconstruction,
    ReconstructionFrame,
    SessionFrameSelection,
    TargetArea,
)
from backend.db.models import Session as SessionModel
from backend.services.reconstruction import state
from backend.services.reconstruction.paths import rec_log_path
from backend.services.storage_summary_cache import invalidate_storage_summary_cache

pytestmark = pytest.mark.usefixtures("db_session")


@pytest.fixture(autouse=True)
def cfg(monkeypatch, tmp_path):
    """Every storage root in a temporary folder, for each module that reads or writes files."""
    roots = {
        name: str(tmp_path / name)
        for name in ("imports_dir", "processed_dir", "exports_dir", "data_dir")
    }
    config = replace(get_config(), **roots)
    for module in (
        "services.reconstruction.state",
        "services.reconstruction.paths",
        "services.share_bundle",
        "services.session_bundle",
        "routers.export",
        "routers.sessions",
        "routers.storage",
        "routers.reconstruction._common",
        "routers.reconstruction.lifecycle",
    ):
        monkeypatch.setattr(f"backend.{module}.get_config", lambda: config, raising=False)
    return config


def _db(client):
    return client.app.state.test_db_session


def _session(db, tmp_path: Path, name: str, count: int = 3):
    session = SessionModel(name=name, folder_path=str(tmp_path / name))
    db.add(session)
    db.commit()
    images = []
    for index in range(count):
        path = tmp_path / f"{name}_{index}.jpg"
        path.write_bytes(b"jpg")
        images.append(
            Image(session_id=session.id, filename=path.name, filepath=str(path), usable=True)
        )
    db.add_all(images)
    db.commit()
    return session, images


def _run(db, session, images, **values):
    values = {"status": "failed", "preset": "quick", "frames_used": len(images), **values}
    rec = Reconstruction(session_id=session.id, **values)
    db.add(rec)
    db.commit()
    db.add_all(ReconstructionFrame(reconstruction_id=rec.id, image_id=i.id) for i in images)
    db.commit()
    return rec


def _frame_ids(db, rec_id: int) -> set[int]:
    rows = db.query(ReconstructionFrame).filter_by(reconstruction_id=rec_id)
    return {row.image_id for row in rows}


def _assert_refused(client, rec, words: str, status: int = 422):
    db = _db(client)
    before = db.query(Reconstruction).count()
    plan = client.get(f"/reconstruction/{rec.id}/restart-plan").json()
    assert plan["allowed"] is False
    assert words in plan["reason"]
    response = client.post(f"/reconstruction/{rec.id}/restart", json={"confirm": True})
    assert response.status_code == status, response.text
    assert words in response.json()["detail"]
    assert db.query(Reconstruction).count() == before


@pytest.mark.parametrize("status", ["complete", "archived", "pending"])
def test_restart_refuses_runs_that_did_not_fail(client, tmp_path, status):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images, status=status)
    _assert_refused(client, rec, "failed or cancelled", 409)


def test_restart_refuses_while_another_run_is_live(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    _run(db, session, images, status="running_colmap")
    _assert_refused(client, rec, "already in progress", 409)


def test_restart_refuses_when_photos_were_deleted(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    db.delete(images[0])
    db.commit()
    _assert_refused(client, rec, "1 of its 3 photos was deleted")


def test_restart_refuses_unusable_photos(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    images[0].usable = False
    db.commit()
    _assert_refused(client, rec, "no longer marked usable")


def test_restart_refuses_photos_missing_from_disk(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    Path(images[0].filepath).unlink()
    _assert_refused(client, rec, "cannot be found on disk")


def test_restart_refuses_a_run_with_no_recorded_photos(client, tmp_path):
    db = _db(client)
    session, _ = _session(db, tmp_path, "a")
    rec = _run(db, session, [], frames_used=0)
    _assert_refused(client, rec, "did not record which photos")


def test_restart_refuses_a_preset_that_no_longer_exists(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images, preset="balanced")
    _assert_refused(client, rec, "no longer exists")


@pytest.mark.parametrize(
    "error",
    ["GPU ran out of memory \u2014 switch to 'quick' preset", "CUDA out of memory: tried 2 GiB"],
)
def test_restart_refuses_after_running_out_of_gpu_memory(client, tmp_path, error):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images, error_msg=error)
    _assert_refused(client, rec, "Reconstruct")


def test_restart_needs_confirmation(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    assert client.post(f"/reconstruction/{rec.id}/restart", json={}).status_code == 422
    assert db.query(Reconstruction).count() == 1


def test_restart_of_an_unknown_run_is_404(client):
    assert client.get("/reconstruction/999/restart-plan").status_code == 404
    response = client.post("/reconstruction/999/restart", json={"confirm": True})
    assert response.status_code == 404


def test_restart_plan_starts_nothing(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)

    plan = client.get(f"/reconstruction/{rec.id}/restart-plan")

    assert plan.json() == {
        "allowed": True,
        "reason": None,
        "preset": "quick",
        "photo_count": 3,
    }
    assert db.query(Reconstruction).count() == 1
    assert db.query(JobQueueEntry).count() == 0


@pytest.mark.parametrize("status", ["failed", "cancelled"])
def test_restart_reuses_the_recorded_photos_and_keeps_the_old_run(client, tmp_path, status):
    db = _db(client)
    session, images = _session(db, tmp_path, "a", count=4)
    parent = _run(db, session, images, status="complete")
    rec = _run(
        db, session, images[:2], status=status, error_msg="boom",
        parent_reconstruction_id=parent.id,
    )
    # Since then: more photos, a different selection and a target area.
    db.add(SessionFrameSelection(session_id=session.id, image_id=images[3].id))
    db.add(TargetArea(name="elsewhere", geom_geojson="{}"))
    db.commit()

    response = client.post(f"/reconstruction/{rec.id}/restart", json={"confirm": True})

    assert response.status_code == 201, response.text
    new = response.json()
    assert new["id"] != rec.id
    assert new["preset"] == "quick"
    assert new["parent_reconstruction_id"] == parent.id
    assert new["frames_used"] == 2
    assert _frame_ids(db, new["id"]) == {images[0].id, images[1].id}
    db.expire_all()
    assert (rec.status, rec.error_msg) == (status, "boom")
    assert [row.image_id for row in db.query(SessionFrameSelection)] == [images[3].id]


def test_restart_keeps_a_merged_runs_sessions_and_photos(client, tmp_path):
    db = _db(client)
    first, first_images = _session(db, tmp_path, "a")
    second, second_images = _session(db, tmp_path, "b")
    photos = [first_images[0], second_images[1]]
    rec = _run(db, first, photos, source_session_ids=json.dumps([first.id, second.id]))

    response = client.post(f"/reconstruction/{rec.id}/restart", json={"confirm": True})

    assert response.status_code == 201, response.text
    new = db.get(Reconstruction, response.json()["id"])
    assert new.session_id == first.id
    assert json.loads(new.source_session_ids) == [first.id, second.id]
    assert _frame_ids(db, new.id) == {image.id for image in photos}


def test_two_restarts_at_once_give_one_run(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    url = f"/reconstruction/{rec.id}/restart"

    def restart(_):
        return client.post(url, json={"confirm": True}).status_code

    with ThreadPoolExecutor(2) as pool:
        codes = sorted(pool.map(restart, range(2)))

    assert codes == [201, 409]
    assert db.query(Reconstruction).count() == 2
    assert db.query(JobQueueEntry).count() == 1


def test_log_survives_cleared_memory(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    state._log_rec(rec.id, "COLMAP: starting")
    state._log_rec(rec.id, "it broke")
    state.clear_rec_logs()

    lines = client.get(f"/reconstruction/{rec.id}/log").json()["lines"]
    assert [line.split(" ", 1)[1] for line in lines] == ["COLMAP: starting", "it broke"]
    assert client.get(f"/reconstruction/{rec.id}/log?limit=1").json()["lines"] == lines[-1:]


def test_a_failure_is_written_to_the_log(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    state._update_rec(db, rec.id, status="failed", error_msg="COLMAP mapper failed: no pair")
    state.clear_rec_logs()

    lines = client.get(f"/reconstruction/{rec.id}/log").json()["lines"]
    assert [line.split(" ", 1)[1] for line in lines] == ["Failed: COLMAP mapper failed: no pair"]


def test_log_file_stays_bounded(monkeypatch, cfg):
    monkeypatch.setattr(state, "_LOG_FILE_MAX_BYTES", 2000)
    for index in range(500):
        state._log_rec(7, f"line {index}")
    state._log_rec(7, "x" * 10_000)

    assert rec_log_path(7, cfg).stat().st_size <= 2000
    state._log_rec(7, "last")
    state.clear_rec_logs()
    assert state.get_rec_log(7)[-1].endswith("last")


def test_a_failed_log_write_does_not_raise(monkeypatch):
    def refuse(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(Path, "open", refuse)
    state._log_rec(8, "still running")
    assert state.get_rec_log(8)[-1].endswith("still running")


def test_a_new_run_does_not_inherit_a_reused_ids_log(client, tmp_path):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    state._log_rec(rec.id + 1, "from a run that is gone")

    new_id = client.post(f"/reconstruction/{rec.id}/restart", json={"confirm": True}).json()["id"]

    assert new_id == rec.id + 1
    assert client.get(f"/reconstruction/{new_id}/log").json()["lines"] == []


@pytest.mark.parametrize("target", ["run", "session"])
def test_deleting_removes_the_log(client, tmp_path, cfg, target):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    rec = _run(db, session, images)
    state._log_rec(rec.id, "hello")
    path = rec_log_path(rec.id, cfg)
    assert path.is_file()

    url = f"/reconstruction/{rec.id}" if target == "run" else f"/sessions/{session.id}"
    assert client.delete(url).status_code == 200

    assert not path.exists()


def test_log_is_left_out_of_both_bundles(client, tmp_path, cfg):
    db = _db(client)
    session, images = _session(db, tmp_path, "a")
    splat = Path(cfg.exports_dir) / "1" / "splat.ply"
    splat.parent.mkdir(parents=True)
    splat.write_bytes(b"ply")
    rec = _run(db, session, images, status="complete", splat_path=str(splat))
    state._log_rec(rec.id, "SECRET-LOG-LINE")

    for url in (
        f"/export/reconstructions/{rec.id}/share-bundle",
        f"/sessions/{session.id}/archive",
    ):
        assert client.post(url).status_code == 200

    archives = list(Path(cfg.exports_dir).rglob("*.zip"))
    assert len(archives) == 2
    for archive in archives:
        with zipfile.ZipFile(archive) as zf:
            for name in zf.namelist():
                assert "run_logs" not in name
                assert b"SECRET-LOG-LINE" not in zf.read(name)


def test_storage_summary_counts_the_log(client, cfg):
    state._log_rec(9, "hello")
    invalidate_storage_summary_cache()

    size = rec_log_path(9, cfg).stat().st_size
    assert client.get("/storage/summary").json()["by_type"]["data"] >= size
    invalidate_storage_summary_cache()
