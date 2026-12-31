"""What GET /sessions/ says about each session: its state, its picture and when it was taken."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from backend.db.models import (
    Image,
    JobQueueEntry,
    Project,
    Reconstruction,
    TeslaScene,
)
from backend.db.models import Session as SessionModel
from backend.services import session_list
from backend.services.tesla import scene_job
from tests.conftest import test_engine
from tests.sql_statements import recorded_statements

CASES = json.loads((Path(__file__).parents[1] / "session_states.json").read_text("utf-8"))


@pytest.fixture
def db(db_session):
    return db_session


def _add(db, *rows):
    db.add_all(rows)
    db.commit()
    return rows[0]


def _session(db, **values) -> SessionModel:
    values = {"name": "Barn roof", "photo_count": 3, "usable_count": 2, **values}
    return _add(db, SessionModel(folder_path="", **values))


def _photo(db, session, when=None, **values) -> Image:
    values = {"filename": "a.jpg", "filepath": "/tmp/a.jpg", "timestamp": when, **values}
    return _add(db, Image(session_id=session.id, **values))


def _run(db, session, status="complete", step="done", picture: Path | None = None):
    row = Reconstruction(session_id=session.id, status=status, step=step)
    row.thumb_path = str(picture) if picture else None
    return _add(db, row)


def _build(db, session, status, folder="a") -> TeslaScene:
    """An attempt to build a drive's scene, and the job that did or does it."""
    interrupted = status == "interrupted"
    job = JobQueueEntry(
        job_type="tesla_scene",
        target_id=session.id,
        status={"complete": "completed", "interrupted": "failed"}.get(status, status),
        error_msg="Interrupted by API restart" if interrupted else None,
    )
    _add(db, job)
    scene = TeslaScene(
        session_id=session.id, digest="d", job_id=job.id, folder=folder,
        window_start_us=0, window_end_us=1, window_digest="w",
        gaussian_count=9 if status == "complete" else None,
    )
    return _add(db, scene)


def _listed(client, session) -> dict:
    answer = client.get("/sessions/")
    assert answer.status_code == 200, answer.text
    return next(row for row in answer.json() if row["id"] == session.id)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_the_state_of_a_session(client, db, monkeypatch, case):
    """The browser's rule goes through the same cases (sessionState.test.ts)."""
    monkeypatch.setattr(session_list, "get_progress", lambda session_id: {
        "status": "running" if case.get("importing") else "unknown"
    })
    session = _session(
        db, source=case["source"], photo_count=case["photos"], usable_count=case["usable"]
    )
    for run in reversed(case["runs"]):
        if case["source"] == "tesla":
            _build(db, session, run["status"])
        else:
            _run(db, session, run["status"], run.get("step", ""))
    assert _listed(client, session)["state"] == case["state"]


def test_the_picture_is_the_newest_scenes_else_the_first_usable_photo(client, db, tmp_path):
    session = _session(db)
    listed = _listed(client, session)
    assert (listed["picture"], listed["taken_at"]) == (None, None)

    noon = datetime(2026, 10, 14, 12, tzinfo=UTC)
    blurry = _photo(db, session, noon.replace(hour=9), usable=False)
    _photo(db, session, noon.replace(hour=10), usable=False)
    listed = _listed(client, session)
    assert listed["picture"] == f"/images/{blurry.id}/thumb"  # better than none

    _photo(db, session)  # nobody knows when
    _photo(db, session, noon.replace(hour=13))
    first = _photo(db, session, noon)
    _photo(db, _session(db, name="Another"), noon.replace(hour=1))
    listed = _listed(client, session)
    assert listed["picture"] == f"/images/{first.id}/thumb"
    assert listed["taken_at"] == "2026-10-14T12:00:00Z"

    picture = tmp_path / "splat.jpg"
    picture.write_bytes(b"jpeg")
    older = _run(db, session, picture=picture)
    _run(db, session, status="failed", step="colmap")
    _run(db, session, step="colmap_only")
    assert _listed(client, session)["picture"] == f"/reconstruction/{older.id}/thumbnail"

    # It could not be drawn: a photo then, never the picture of an older scene.
    newest = _run(db, session)
    assert _listed(client, session)["picture"] == f"/images/{first.id}/thumb"
    newest.thumb_path = str(tmp_path / "gone.jpg")
    db.commit()
    assert _listed(client, session)["picture"] == f"/images/{first.id}/thumb"


def test_a_time_without_a_zone_is_sent_without_one(client, db):
    session = _session(db)
    _photo(db, session, datetime(2026, 10, 14, 12, tzinfo=UTC), timestamp_has_zone=False)
    assert _listed(client, session)["taken_at"] == "2026-10-14T12:00:00"


def test_a_drive_shows_its_newest_scene(client, db, tmp_path, monkeypatch):
    monkeypatch.setattr(scene_job, "_root", lambda: tmp_path)
    session = _session(db, source="tesla", photo_count=0, usable_count=0)
    scene = _build(db, session, "complete", folder="kept")
    _build(db, session, "failed", folder="gone")
    assert _listed(client, session)["picture"] is None  # built before scenes had pictures
    folder = tmp_path / str(session.id) / "kept"
    folder.mkdir(parents=True)
    (folder / "scene.jpg").write_bytes(b"jpeg")
    address = f"/sessions/{session.id}/tesla/scenes/{scene.id}/picture"
    assert _listed(client, session)["picture"] == address


def test_a_run_names_its_picture(client, db, tmp_path):
    picture = tmp_path / "splat.jpg"
    picture.write_bytes(b"jpeg")
    session = _session(db)
    drawn, plain = _run(db, session, picture=picture), _run(db, session)
    pictures = {run["id"]: run["picture"] for run in client.get("/jobs/").json()}
    assert pictures == {drawn.id: f"/reconstruction/{drawn.id}/thumbnail", plain.id: None}


def test_a_projects_sessions_say_the_same(client, db):
    project = _add(db, Project(name="Home farm"))
    session = _session(db, project_id=project.id)
    _photo(db, session, datetime(2026, 10, 14, 12, tzinfo=UTC))
    assert client.get(f"/projects/{project.id}/sessions").json() == [_listed(client, session)]


def test_more_sessions_do_not_mean_more_queries(client, db):
    def queries() -> int:
        with recorded_statements(test_engine) as statements:
            assert client.get("/sessions/").status_code == 200
        return len(statements)

    def fill(count: int) -> None:
        for _ in range(count):
            session = _session(db)
            _photo(db, session)
            _run(db, session)
            _build(db, _session(db, source="tesla"), "failed")

    fill(1)
    few = queries()
    fill(12)
    assert queries() == few


def test_a_half_typed_word_finds_a_session(client, db):
    barn, other = _session(db, name="Barn roof"), _session(db, name="Creek crossing")
    found = {q: [s["id"] for s in client.get("/sessions/search", params={"q": q}).json()]
             for q in ("bar", "roo bar", "cros", "arn")}
    assert found == {"bar": [barn.id], "roo bar": [barn.id], "cros": [other.id], "arn": []}
