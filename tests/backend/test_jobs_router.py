from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from backend.db.models import JobQueueEntry, Reconstruction
from backend.db.models import Session as SessionModel
from backend.main import app


@pytest.fixture
def client(setup_test_db):
    with TestClient(app) as c:
        yield c


def _get_db(client):  # noqa: ARG001
    return app.state.test_db_session


def _make_session(db):
    s = SessionModel(name="Test", folder_path="/tmp/test", import_mode="copy")
    db.add(s)
    db.commit()
    db.refresh(s)
    return s


def test_list_jobs_empty(client):
    resp = client.get("/jobs/")
    assert resp.status_code == 200
    assert resp.json() == []


def test_list_jobs_returns_reconstruction_shape(client):
    db = _get_db(client)
    s = _make_session(db)
    rec = Reconstruction(
        session_id=s.id,
        preset="quick",
        status="complete",
        progress_pct=100.0,
        frames_used=5,
    )
    db.add(rec)
    db.commit()

    resp = client.get("/jobs/")
    assert resp.status_code == 200
    jobs = resp.json()
    assert len(jobs) == 1
    job = jobs[0]
    assert job["type"] == "reconstruction"
    assert job["status"] == "complete"
    assert job["session_id"] == s.id
    assert job["preset"] == "quick"
    assert job["frames_used"] == 5
    assert job["progress_pct"] == 100.0
    for field in ["id", "step", "started_at", "completed_at", "error_msg"]:
        assert field in job


def test_list_jobs_orders_by_started_at_desc(client):
    db = _get_db(client)
    s = _make_session(db)
    base = datetime.now(UTC)
    recs = []
    for i in range(3):
        rec = Reconstruction(
            session_id=s.id,
            preset="quick",
            status="complete",
            progress_pct=100.0,
            frames_used=i + 1,
            started_at=base + timedelta(seconds=i),
        )
        db.add(rec)
        recs.append(rec)
    db.commit()
    for r in recs:
        db.refresh(r)

    resp = client.get("/jobs/")
    jobs = resp.json()
    session_jobs = [j for j in jobs if j["session_id"] == s.id]
    assert len(session_jobs) == 3
    ids = [j["id"] for j in session_jobs]
    assert ids == sorted(ids, reverse=True)


def test_list_jobs_puts_queued_runs_first_and_a_cancelled_one_in_its_place(client):
    db = _get_db(client)
    base = datetime.now(UTC)
    rows = {
        "old": {"status": "complete", "started_at": base},
        "never started": {"status": "cancelled", "completed_at": base + timedelta(hours=1)},
        "new": {"status": "running_colmap", "started_at": base + timedelta(hours=2)},
        "queued": {"status": "pending"},
    }
    names = {}
    for name, row in rows.items():
        rec = Reconstruction(session_id=_make_session(db).id, preset="quick", frames_used=1, **row)
        db.add(rec)
        db.commit()
        names[rec.id] = name

    listed = [names[job["id"]] for job in client.get("/jobs/").json() if job["id"] in names]
    assert listed == ["queued", "new", "never started", "old"]


def test_list_jobs_supports_skip_limit_and_status_filter(client):
    db = _get_db(client)
    s = _make_session(db)
    base = datetime.now(UTC)
    recs = []
    for i, status in enumerate(["complete", "failed", "complete", "failed"]):
        rec = Reconstruction(
            session_id=s.id,
            preset="quick",
            status=status,
            progress_pct=100.0 if status == "complete" else 25.0,
            frames_used=i + 1,
            started_at=base + timedelta(seconds=i),
        )
        db.add(rec)
        recs.append(rec)
    db.commit()
    for r in recs:
        db.refresh(r)

    resp = client.get("/jobs/?status=complete&skip=1&limit=1")

    assert resp.status_code == 200
    jobs = resp.json()
    assert len(jobs) == 1
    assert jobs[0]["status"] == "complete"
    assert jobs[0]["id"] == recs[0].id


def test_a_sessions_runs_are_found_behind_newer_ones_of_others(client):
    db = _get_db(client)
    mine, other = _make_session(db), _make_session(db)
    base = datetime.now(UTC)
    for i, session in enumerate([mine, other, other]):
        db.add(Reconstruction(
            session_id=session.id, preset="quick", status="complete", progress_pct=100.0,
            frames_used=i, started_at=base + timedelta(seconds=i),
        ))
    db.commit()

    jobs = client.get(f"/jobs/?session_id={mine.id}&limit=1").json()

    assert [job["frames_used"] for job in jobs] == [0]
    assert client.get("/jobs/?session_id=99").json() == []


def test_list_jobs_validates_pagination_params(client):
    resp = client.get("/jobs/?skip=-1&limit=0")
    assert resp.status_code == 422


def test_rows_with_a_status_no_longer_in_use_are_still_served(client):
    db = _get_db(client)
    rec = Reconstruction(session_id=_make_session(db).id, status="running", ortho_status="done")
    job = JobQueueEntry(job_type="retired_job", target_id=1, status="done")
    db.add_all([rec, job])
    db.commit()

    assert client.get("/jobs/").json()[0]["status"] == "running"
    assert client.get("/jobs/queue").json()[0]["status"] == "done"
    assert client.get(f"/jobs/queue/{job.id}").json()["status"] == "done"
    assert client.get(f"/reconstruction/{rec.id}/status").json()["status"] == "running"
    assert client.get(f"/reconstruction/{rec.id}/ortho/status").json()["ortho_status"] == "done"
