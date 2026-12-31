"""Tesla sessions: choosing recordings, inspecting them, and everything they are refused.

Synthetic folders and a stand-in ffprobe. No real footage and no real processes.
"""

import json
import logging
import shutil
import sqlite3
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.routing import iter_route_contexts
from fastapi.testclient import TestClient

from backend.core import config
from backend.core.config import get_config
from backend.db.models import (
    CoverageRun,
    Image,
    JobQueueEntry,
    MissionPlan,
    Project,
    Reconstruction,
    SessionComparison,
    ShareLink,
    TargetArea,
    TeslaCapture,
)
from backend.db.models import Session as SessionModel
from backend.main import app
from backend.services import artifact_backup, job_queue
from backend.services.ingest_orchestrator import fail_interrupted_imports
from backend.services.share_links import token_hash
from backend.services.storage_lifecycle import apply_policy, list_orphaned_uploads
from backend.services.tesla import guard, inventory, store
from tests.backend.test_tesla_inventory import (
    EVENT,
    FOUR,
    FakeProbe,
    clips,
    snapshot,
)
from tests.conftest import TestSessionLocal, test_engine

pytestmark = pytest.mark.integration


@pytest.fixture
def probe(monkeypatch):
    fake = FakeProbe()
    monkeypatch.setattr(inventory.shutil, "which", lambda _: "/usr/bin/ffprobe")
    monkeypatch.setattr(inventory.subprocess, "Popen", fake)
    return fake


@pytest.fixture
def roots(monkeypatch, tmp_path):
    configured = [str(tmp_path / "media")]
    (tmp_path / "media").mkdir()
    monkeypatch.setattr(store, "get_tesla_config", lambda: {"media_roots": configured})
    store._selections.clear()
    return configured


@pytest.fixture
def drive(roots, tmp_path):
    root = tmp_path / "media" / "TeslaCam"
    clips(root / "SavedClips" / EVENT, roles=FOUR)
    return root


@pytest.fixture
def local(db_session, monkeypatch):
    monkeypatch.setattr(job_queue, "_make_session", TestSessionLocal)
    return TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))


def select(client, **body):
    return client.post("/tesla/selections", json=body)


def create(client, folder, **extra) -> int:
    chosen = select(client, folder=str(folder))
    assert chosen.status_code == 200, chosen.text
    body = {"selection_id": chosen.json()["selection_id"], "name": "Drive", **extra}
    made = client.post("/sessions/tesla", json=body)
    assert made.status_code == 200, made.text
    return made.json()["id"]


def run_job(job_id: int) -> None:
    """Run one queued job the way the worker does, in this thread."""
    with TestSessionLocal() as db:
        assert job_queue._claim_pending(db, job_id, datetime.now(UTC))
        entry = db.get(JobQueueEntry, job_id)
        args = (entry.id, entry.job_type, entry.target_id, entry.payload_json)
    cancel = job_queue._cancel_events.setdefault(job_id, threading.Event())
    job_queue._execute_job(*args, cancel)


def inspect(client, session_id: int) -> int:
    started = client.post(f"/sessions/{session_id}/tesla/inspect")
    assert started.status_code == 202, started.text
    run_job(started.json()["job_id"])
    return started.json()["job_id"]


def capture(client, session_id: int, **params) -> dict:
    response = client.get(f"/sessions/{session_id}/tesla/capture", params=params)
    assert response.status_code == 200, response.text
    return response.json()


# ---- create, inspect, read, delete ----


def test_create_inspect_and_delete_leave_the_recordings_unchanged(
    local, drive, probe, tmp_path, caplog
):
    before = snapshot(drive)
    with caplog.at_level(logging.DEBUG):
        session_id = create(local, drive)
        session = local.get(f"/sessions/{session_id}").json()
        assert session["source"] == "tesla"
        assert session["folder_path"] is None
        assert (session["photo_count"], session["usable_count"]) == (0, 0)
        assert capture(local, session_id)["inspection_state"] == "not_inspected"
        job_id = inspect(local, session_id)

        found = capture(local, session_id)
        assert found["inspection_state"] == "complete"
        assert found["manifest_state"] == "ready"
        assert found["media_available"] is True
        assert found["total_groups"] == 1
        assert [c["role"] for c in found["groups"][0]["clips"]] == list(FOUR)
        assert {c["state"] for c in found["groups"][0]["clips"]} == {"usable"}
        assert len(found["digest"]) == 64
        job = local.get(f"/jobs/queue/{job_id}").json()
        assert job["status"] == "completed"
        assert (
            apply_policy(
                [{"target": t, "age_days": 0} for t in ("raw_frames", "reconstruction_artifacts")],
                execute=True,
                db=TestSessionLocal(),
            )["summary"]["total_items"]
            == 0
        )
        assert local.delete(f"/sessions/{session_id}").status_code == 200

    assert snapshot(drive) == before
    seen = json.dumps([session, found, job, local.get("/jobs/queue").json()]) + caplog.text
    assert str(tmp_path) not in seen
    for private in ("pts", "sha256", "time_base", "video"):
        assert f'"{private}' not in json.dumps(found)
    with TestSessionLocal() as db:
        assert db.query(TeslaCapture).count() == 0
        assert db.query(Image).count() == 0


def test_a_private_selection_and_capture_never_show_in_repr(roots, tmp_path):
    selection = store.Selection(root=str(tmp_path))
    assert str(tmp_path) not in repr(selection)
    assert str(tmp_path) not in repr(TeslaCapture(selection_json=selection.to_json()))


def test_groups_are_paged(local, drive, probe):
    clips(drive / "RecentClips", stamp="2026-01-02_05-00-00")
    session_id = create(local, drive)
    inspect(local, session_id)
    page = capture(local, session_id, offset=1, limit=1)
    assert (page["total_groups"], page["offset"], len(page["groups"])) == (2, 1, 1)
    url = f"/sessions/{session_id}/tesla/capture"
    assert local.get(url, params={"limit": 101}).status_code == 422


def test_an_unknown_manifest_version_asks_for_a_new_inspection(local, drive, probe):
    session_id = create(local, drive)
    inspect(local, session_id)
    with TestSessionLocal() as db:
        db.get(TeslaCapture, session_id).schema_version = inventory.SCHEMA_VERSION + 1
        db.commit()
    found = capture(local, session_id)
    assert (found["manifest_state"], found["groups"], found["digest"]) == (
        "inspect_again",
        [],
        None,
    )
    with TestSessionLocal() as db:
        row = db.get(TeslaCapture, session_id)
        row.schema_version, row.manifest = inventory.SCHEMA_VERSION, b"damaged"
        db.commit()
    assert capture(local, session_id)["manifest_state"] == "inspect_again"


def test_capture_and_inspect_are_only_for_tesla_sessions(local, drive):
    session_id = create(local, drive)
    with TestSessionLocal() as db:
        drone = SessionModel(name="drone")
        db.add(drone)
        db.commit()
        drone_id = drone.id
    assert local.get(f"/sessions/{drone_id}").json()["source"] == "drone"
    for other, status in ((drone_id, 409), (session_id + 1000, 404)):
        assert local.get(f"/sessions/{other}/tesla/capture").status_code == status
        assert local.post(f"/sessions/{other}/tesla/inspect").status_code == status


def test_a_session_without_recordings_chosen_says_so(local):
    with TestSessionLocal() as db:
        session = SessionModel(name="restored", source="tesla")
        db.add(session)
        db.commit()
        session_id = session.id
    response = local.get(f"/sessions/{session_id}/tesla/capture")
    assert response.status_code == 409
    assert "create it again" in response.json()["detail"]


def test_a_missing_drive_is_a_normal_answer(local, drive, probe, tmp_path):
    session_id = create(local, drive)
    inspect(local, session_id)
    digest = capture(local, session_id)["digest"]
    drive.rename(tmp_path / "unplugged")

    found = capture(local, session_id)
    assert found["media_available"] is False
    assert found["digest"] == digest and found["total_groups"] == 1
    assert local.get(f"/sessions/{session_id}").status_code == 200
    inspect(local, session_id)
    failed = capture(local, session_id)
    assert failed["inspection_state"] == "failed"
    assert failed["inspection_error"] == store.NOT_CONNECTED
    assert failed["digest"] == digest
    assert local.delete(f"/sessions/{session_id}").status_code == 200


def test_a_drive_pulled_during_the_inspection_keeps_the_previous_manifest(
    local, drive, probe, tmp_path
):
    session_id = create(local, drive)
    inspect(local, session_id)
    digest = capture(local, session_id)["digest"]
    probe.on_start = lambda _: drive.exists() and drive.rename(tmp_path / "pulled")
    inspect(local, session_id)
    found = capture(local, session_id)
    assert (found["inspection_state"], found["digest"]) == ("failed", digest)


def test_a_drive_missing_at_creation_and_at_selection(local, roots, tmp_path):
    gone = tmp_path / "media" / "gone"
    assert select(local, folder=str(gone)).status_code == 422
    gone.mkdir()
    token = select(local, folder=str(gone)).json()["selection_id"]
    gone.rmdir()
    body = {"selection_id": token, "name": "Drive"}
    session_id = local.post("/sessions/tesla", json=body).json()["id"]
    assert capture(local, session_id)["media_available"] is False


def test_a_failed_inspection_hides_what_went_wrong(local, drive, probe, monkeypatch, caplog):
    session_id = create(local, drive)

    def broken(*_args, **_kwargs):
        raise OSError(5, "boom", str(drive))

    monkeypatch.setattr(inventory, "inspect_capture", broken)
    with caplog.at_level(logging.DEBUG):
        job_id = inspect(local, session_id)
    job = local.get(f"/jobs/queue/{job_id}").json()
    assert job["error_msg"] == "The inspection failed (OSError)."
    assert str(drive) not in json.dumps(job) + caplog.text


# ---- one inspection at a time, cancellation, restart ----


def test_only_one_of_two_connections_can_start_an_inspection(local, drive):
    session_id = create(local, drive)
    for _ in range(10):
        barrier, won = threading.Barrier(2), []

        def start(barrier=barrier, won=won):
            with TestSessionLocal() as db:
                barrier.wait()
                won.append(store.start_inspection(db, session_id))

        threads = [threading.Thread(target=start) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        (job_id,) = [w for w in won if w is not None]
        assert len(won) == 2
        assert job_queue.cancel_job(job_id)


def test_a_second_request_and_a_delete_are_refused_while_it_runs(local, drive):
    session_id = create(local, drive)
    with TestSessionLocal() as db:
        project = Project(name="Trips")
        db.add(project)
        db.commit()
        project_id = project.id
        db.get(SessionModel, session_id).project_id = project_id
        db.commit()
    job_id = local.post(f"/sessions/{session_id}/tesla/inspect").json()["job_id"]
    assert local.post(f"/sessions/{session_id}/tesla/inspect").status_code == 409
    for url in (f"/sessions/{session_id}", f"/projects/{project_id}"):
        refused = local.delete(url)
        assert refused.status_code == 409 and "being inspected" in refused.json()["detail"]
    bulk = {"session_ids": [session_id], "operation": "delete", "confirm": "DELETE"}
    assert local.post("/sessions/bulk", json=bulk).json()["outcomes"][0]["ok"] is False

    assert local.post(f"/jobs/queue/{job_id}/cancel").status_code == 200
    assert capture(local, session_id)["inspection_state"] == "cancelled"
    assert local.delete(f"/projects/{project_id}").status_code == 200


def test_a_cancelled_inspection_leaves_the_previous_manifest(local, drive, probe):
    session_id = create(local, drive)
    inspect(local, session_id)
    digest = capture(local, session_id)["digest"]
    clips(drive / "RecentClips", stamp="2026-01-02_05-00-00")

    job_id = local.post(f"/sessions/{session_id}/tesla/inspect").json()["job_id"]
    probe.on_start = lambda _: job_queue.cancel_job(job_id)
    run_job(job_id)
    found = capture(local, session_id)
    assert (found["inspection_state"], found["digest"]) == ("cancelled", digest)


def test_an_inspection_cancelled_as_it_finished_stores_nothing(local, drive, probe, monkeypatch):
    session_id = create(local, drive)
    job_id = local.post(f"/sessions/{session_id}/tesla/inspect").json()["job_id"]
    real = inventory.inspect_capture

    def then_cancel(selection, **kwargs):
        manifest = real(selection)
        with TestSessionLocal() as db:
            db.get(JobQueueEntry, job_id).status = "cancelled"
            db.commit()
        return manifest

    monkeypatch.setattr(inventory, "inspect_capture", then_cancel)
    run_job(job_id)
    assert capture(local, session_id)["manifest_state"] == "none"


def test_an_inspection_cut_off_by_a_restart_can_be_started_again(local, drive, probe):
    session_id = create(local, drive)
    inspect(local, session_id)
    digest = capture(local, session_id)["digest"]
    job_id = local.post(f"/sessions/{session_id}/tesla/inspect").json()["job_id"]
    with TestSessionLocal() as db:
        assert job_queue._claim_pending(db, job_id, datetime.now(UTC))

    assert job_queue.claim_stale_jobs() == 1

    found = capture(local, session_id)
    assert (found["inspection_state"], found["digest"]) == ("interrupted", digest)
    inspect(local, session_id)
    assert capture(local, session_id)["inspection_state"] == "complete"


# ---- choosing recordings ----


def test_no_configured_folder_says_what_to_add(local, roots, tmp_path):
    roots.clear()
    response = select(local, folder=str(tmp_path / "media"))
    assert response.status_code == 422
    assert "tesla.media_roots" in response.json()["detail"]


def test_locations_outside_the_configured_folders_are_refused(local, drive, tmp_path):
    outside = tmp_path / "outside"
    clips(outside)
    (drive / "out").symlink_to(outside, target_is_directory=True)
    linked_file = drive / "SavedClips" / "linked.mp4"
    linked_file.symlink_to(next(outside.iterdir()))
    bodies = [
        {"folder": str(outside)},
        {"folder": str(drive / "out")},
        {"folder": str(drive) + "/../../outside"},
        {"folder": str(drive) + "/SavedClips/.."},
        {"folder": "media/TeslaCam"},
        {"folder": str(drive) + "\0"},
        {"folder": str(tmp_path / "does-not-exist")},
        {"files": [str(linked_file)]},
        {"files": [str(next((drive / "SavedClips" / EVENT).iterdir())), str(outside)]},
        {"files": [str(drive)]},
    ]
    messages = set()
    for body in bodies:
        response = select(local, **body)
        assert response.status_code == 422, body
        messages.add(response.json()["detail"])
    assert messages == {store.NOT_ALLOWED}
    for body in ({}, {"files": []}, {"folder": str(drive), "files": [str(drive)]}):
        assert select(local, **body).status_code == 422
    unencodable = '{"folder": "/\\ud800"}'
    headers = {"content-type": "application/json"}
    assert local.post("/tesla/selections", content=unencodable, headers=headers).status_code == 422
    assert not store._selections


def test_the_apps_own_storage_cannot_hold_recordings(local, roots, tmp_path):
    roots.append(str(tmp_path))  # a root wide enough to reach app storage
    cfg = get_config()
    for folder in (cfg.imports_dir, cfg.processed_dir, cfg.exports_dir, cfg.data_dir):
        roots.append(folder)
        assert select(local, folder=folder).status_code == 422
    around = store.os.path.commonpath([cfg.imports_dir, cfg.processed_dir])
    roots.append(around)
    assert select(local, folder=around).status_code == 422


def test_a_root_that_is_a_link_and_a_root_listed_twice_work(local, drive, roots, tmp_path):
    link = tmp_path / "shortcut"
    link.symlink_to(tmp_path / "media", target_is_directory=True)
    roots[:] = [str(link), str(link), str(tmp_path / "media")]
    assert select(local, folder=str(link / "TeslaCam")).status_code == 200


def test_a_folder_swapped_for_a_link_after_selection_is_not_opened(local, drive, probe, tmp_path):
    session_id = create(local, drive)
    other = tmp_path / "outside"
    clips(other)
    drive.rename(tmp_path / "media" / "moved")
    drive.symlink_to(other, target_is_directory=True)

    assert capture(local, session_id)["media_available"] is False
    inspect(local, session_id)
    assert capture(local, session_id)["inspection_error"] == store.NOT_ALLOWED
    assert probe.runs == []


def test_a_file_swapped_for_a_link_after_selection_is_quarantined(local, drive, probe, tmp_path):
    files = sorted((drive / "SavedClips" / EVENT).iterdir())
    token = select(local, files=[str(f) for f in files]).json()["selection_id"]
    body = {"selection_id": token, "name": "Drive"}
    session_id = local.post("/sessions/tesla", json=body).json()["id"]
    secret = tmp_path / "secret.mp4"
    secret.write_bytes(b"private")
    files[0].unlink()
    files[0].symlink_to(secret)

    inspect(local, session_id)
    found = capture(local, session_id)
    assert [q["reason"] for q in found["quarantine"]] == ["linked"]
    assert len(probe.runs) == len(FOUR) - 1


def test_a_selection_works_once_and_expires(local, drive, monkeypatch):
    token = select(local, folder=str(drive)).json()["selection_id"]
    body = {"selection_id": token, "name": "Drive"}
    missing_project = {**body, "project_id": 999}
    assert local.post("/sessions/tesla", json=missing_project).status_code == 404
    assert local.post("/sessions/tesla", json=body).status_code == 200
    used = local.post("/sessions/tesla", json=body)

    token = select(local, folder=str(drive)).json()["selection_id"]
    now = store.time.monotonic()
    monkeypatch.setattr(store.time, "monotonic", lambda: now + store.SELECTION_TTL_S + 1)
    expired = local.post("/sessions/tesla", json={**body, "selection_id": token})
    unknown = local.post("/sessions/tesla", json={**body, "selection_id": "unknown"})

    assert used.status_code == expired.status_code == unknown.status_code == 404
    assert used.json() == expired.json() == unknown.json()


def test_only_a_few_selections_are_kept(local, drive):
    tokens = [
        select(local, folder=str(drive)).json()["selection_id"]
        for _ in range(store.MAX_SELECTIONS + 1)
    ]
    assert len(store._selections) == store.MAX_SELECTIONS
    assert store.take_selection(tokens[0]) is None


def test_a_rejected_body_is_not_echoed(local, drive):
    response = local.post("/tesla/selections", json={"folder": [str(drive)]})
    assert response.status_code == 422
    assert str(drive) not in response.text
    response = local.post(
        "/tesla/selections", content=str(drive), headers={"content-type": "application/json"}
    )
    assert response.status_code == 422
    assert str(drive) not in response.text


# ---- who may ask ----


@pytest.mark.parametrize(
    ("client", "base_url", "headers"),
    [
        (("192.168.1.20", 1), "http://localhost", {}),
        (("192.168.1.20", 1), "http://localhost", {"X-Forwarded-For": "127.0.0.1"}),
        (("192.168.1.20", 1), "http://localhost", {"Forwarded": "for=127.0.0.1"}),
        (("127.0.0.1", 1), "http://localhost", {"X-Forwarded-For": "127.0.0.1"}),
        (("127.0.0.1", 1), "http://localhost", {"X-Forwarded-Host": "localhost"}),
        (("127.0.0.1", 1), "http://localhost", {"X-Real-IP": "127.0.0.1"}),
        (("127.0.0.1", 1), "http://localhost", {"Via": "1.1 proxy"}),
        (("127.0.0.1", 1), "http://testserver", {}),
        (("testclient", 1), "http://localhost", {}),
    ],
)
def test_only_this_machine_may_choose_recordings(local, drive, client, base_url, headers):
    other = TestClient(app, base_url=base_url, client=client)
    response = other.post("/tesla/selections", json={"folder": str(drive)}, headers=headers)
    assert response.status_code == 403
    assert not store._selections


@pytest.mark.parametrize(
    "origin", ["https://evil.example", "null", "http://localhost.evil.example"]
)
def test_a_page_from_elsewhere_cannot_use_the_routes_that_act(local, drive, origin):
    session_id = create(local, drive)
    token = select(local, folder=str(drive)).json()["selection_id"]
    headers = {"Origin": origin}
    for url, body in (
        ("/tesla/selections", {"folder": str(drive)}),
        ("/sessions/tesla", {"selection_id": token, "name": "x"}),
        (f"/sessions/{session_id}/tesla/inspect", None),
    ):
        assert local.post(url, json=body, headers=headers).status_code == 403, url
    # The preflight a browser sends before JSON is refused too, and nothing may be read.
    preflight = local.options(
        "/tesla/selections", headers={**headers, "Access-Control-Request-Method": "POST"}
    )
    assert "access-control-allow-origin" not in preflight.headers
    read = local.get(f"/sessions/{session_id}/tesla/capture", headers=headers)
    assert "access-control-allow-origin" not in read.headers
    with TestSessionLocal() as db:
        assert db.query(JobQueueEntry).count() == 0
        assert db.query(SessionModel).count() == 1


@pytest.mark.parametrize("origin", ["http://localhost:5173", "http://localhost"])
def test_the_apps_own_pages_are_allowed(local, drive, origin):
    response = local.post(
        "/tesla/selections", json={"folder": str(drive)}, headers={"Origin": origin}
    )
    assert response.status_code == 200


@pytest.mark.parametrize(
    "content_type", ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; b"]
)
def test_a_simple_form_request_cannot_choose_or_create(local, drive, content_type):
    for url, body in (
        ("/tesla/selections", {"folder": str(drive)}),
        ("/sessions/tesla", {"selection_id": "x", "name": "x"}),
    ):
        response = local.post(url, content=json.dumps(body), headers={"content-type": content_type})
        assert response.status_code in (400, 422), url
        assert str(drive) not in response.text
    assert not store._selections


def test_a_rebound_host_name_is_refused(local, drive):
    response = local.post(
        "/tesla/selections",
        json={"folder": str(drive)},
        headers={"Host": "evil.example", "Origin": "http://evil.example"},
    )
    assert response.status_code == 400


# ---- everything else refuses a Tesla session ----

# Routes that neither take a session nor anything belonging to one. A new route belongs
# here, in guard.ALLOWED, or must answer with the guard.
NOT_ABOUT_A_SESSION = {
    "DELETE /projects/{project_id}",
    "DELETE /storage/file",
    "DELETE /target-areas/{area_id}",
    "GET /auto-import/status",
    "GET /comparisons",
    "GET /docs",
    "GET /docs/oauth2-redirect",
    "GET /health",
    "GET /jobs/queue",
    "GET /jobs/queue/{job_id}",
    "GET /metrics",
    "GET /openapi.json",
    "GET /pin-lock/status",
    "GET /projects/",
    "GET /projects/{project_id}",
    "GET /projects/{project_id}/sessions",
    "GET /projects/{project_id}/trends",
    "GET /reconstruction/backends",
    "GET /reconstruction/splat-transform-available",
    "GET /redoc",
    "GET /sessions/",
    "GET /sessions/search",
    "GET /settings",
    "GET /storage/backup-schedule",
    "GET /storage/files",
    "GET /storage/summary",
    "GET /system/resources",
    "GET /target-areas/",
    "GET /uploads/imports/{upload_id}",
    "GET /webodm/projects/{project_id}/tasks/{task_id}",
    "HEAD /docs",
    "HEAD /docs/oauth2-redirect",
    "HEAD /openapi.json",
    "HEAD /redoc",
    "PATCH /settings",
    "POST /export/reproducibility-manifest",
    "POST /georeferencing/control-points/export",
    "POST /georeferencing/control-points/import",
    "POST /georeferencing/gcp-list",
    "POST /jobs/queue/{job_id}/cancel",
    "POST /pin-lock/unlock",
    "POST /plans/generate",
    "POST /projects/",
    "POST /projects/{project_id}/sessions/import",
    "POST /sessions/import",
    "POST /sessions/restore",
    "POST /sessions/tesla",
    "POST /settings/reset",
    "POST /srt/process",
    "POST /storage/apply-policy",
    "POST /storage/backup",
    "POST /target-areas/",
    "POST /tesla/selections",
    "POST /uploads/imports/check-duplicate",
    "POST /uploads/imports/start",
    "POST /uploads/imports/{upload_id}/cancel",
    "POST /uploads/imports/{upload_id}/chunk",
    "POST /uploads/imports/{upload_id}/complete",
    "POST /webodm/projects/{project_id}/tasks/{task_id}/cancel",
    "POST /webodm/projects/{project_id}/tasks/{task_id}/results",
}


def _everything_a_tesla_session_could_own(db) -> dict:
    """Rows the app never makes for a Tesla session, so that every route has an ID to try."""
    session = SessionModel(name="Drive", source="tesla")
    area = TargetArea(name="a", geom_geojson="{}")
    db.add_all([session, area])
    db.flush()
    rec = Reconstruction(session_id=session.id, status="complete")
    image = Image(session_id=session.id, filename="a.jpg", filepath="a.jpg")
    run = CoverageRun(target_area_id=area.id, session_ids=str(session.id))
    db.add_all([rec, image, run])
    db.flush()
    plan = MissionPlan(target_area_id=area.id, coverage_run_id=run.id)
    link = ShareLink(
        reconstruction_id=rec.id,
        token_hash=token_hash("tesla-token"),
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )
    comparison = SessionComparison(
        session_a_id=session.id,
        session_b_id=session.id,
        reconstruction_a_id=rec.id,
        reconstruction_b_id=rec.id,
    )
    db.add_all([plan, link, comparison])
    db.commit()
    return {
        "session_id": session.id,
        "session_ids": [session.id],
        "session_a_id": session.id,
        "session_b_id": session.id,
        "reconstruction_id": rec.id,
        "reconstruction_a_id": rec.id,
        "reconstruction_b_id": rec.id,
        "parent_reconstruction_id": rec.id,
        "image_id": image.id,
        "image_ids": [image.id],
        "comparison_id": comparison.id,
        "run_id": run.id,
        "coverage_run_id": run.id,
        "plan_id": plan.id,
        "token": "tesla-token",
    }


def _declared(schema: dict, components: dict) -> set[str]:
    if "$ref" in schema:
        return _declared(components[schema["$ref"].rsplit("/", 1)[-1]], components)
    names = set(schema.get("properties", {}))
    for option in schema.get("anyOf", []):
        names |= _declared(option, components)
    return names


def _request_naming(method: str, context, owned: dict, spec: dict) -> dict:
    """A request that names the Tesla session through the route's own declared fields."""
    path = context.path
    operation = spec["paths"].get(path, {}).get(method.lower(), {})
    url = path
    for name in context.param_convertors:
        url = url.replace(f"{{{name}}}", str(owned.get(name, 1)))
    query = {
        p["name"]: owned[p["name"]]
        for p in operation.get("parameters", [])
        if p["in"] == "query" and p["name"] in owned
    }
    request = {"method": method, "url": url, "params": query}
    for kind, content in operation.get("requestBody", {}).get("content", {}).items():
        names = _declared(content["schema"], spec["components"]["schemas"]) & owned.keys()
        body = {name: owned[name] for name in names}
        if kind.startswith("multipart"):
            request |= {"data": body, "files": {"file": ("a.csv", b"")}}
        else:
            request["json"] = body
    return request


def test_every_route_that_reaches_a_session_refuses_a_tesla_one(local):
    with TestSessionLocal() as db:
        owned = _everything_a_tesla_session_could_own(db)
    spec = app.openapi()
    routes = {
        (method, context.path): context
        for context in iter_route_contexts(app.routes)
        for method in context.methods or ()
    }
    keys = {f"{method} {path}" for method, path in routes}
    assert {f"{m} {p}" for m, p in guard.ALLOWED} <= keys
    assert NOT_ABOUT_A_SESSION <= keys
    quiet = TestClient(app, base_url="http://localhost", raise_server_exceptions=False)

    undecided = []
    for (method, path), context in sorted(routes.items()):
        if (method, path) in guard.ALLOWED or f"{method} {path}" in NOT_ABOUT_A_SESSION:
            continue
        response = quiet.request(**_request_naming(method, context, owned, spec))
        if response.status_code != 409 or guard.REFUSAL not in response.text:
            undecided.append(f"{method} {path} -> {response.status_code}")

    assert undecided == []
    with TestSessionLocal() as db:
        assert db.query(JobQueueEntry).count() == 0
        assert db.query(Reconstruction).count() == 1


@pytest.mark.parametrize("spelling", ["{}", " {} ", "{}.0"])
def test_an_id_spelled_another_way_is_still_refused(local, spelling):
    with TestSessionLocal() as db:
        owned = _everything_a_tesla_session_could_own(db)
    body = {"session_id": spelling.format(owned["session_id"])}
    response = local.post("/reconstruction/start", json=body)
    assert response.status_code == 409


def test_organising_still_works_and_archiving_does_not(local, drive):
    session_id = create(local, drive)
    project_id = local.post("/projects/", json={"name": "Trips"}).json()["id"]
    patched = local.patch(f"/sessions/{session_id}", json={"tags": ["a"], "notes": "n"})
    assert patched.json()["tags"] == ["a"]
    move = {"session_ids": [session_id], "operation": "assign_project", "project_id": project_id}
    assert local.post("/sessions/bulk", json=move).json()["outcomes"][0]["ok"] is True
    (listed,) = local.get(f"/projects/{project_id}/sessions").json()
    assert listed["source"] == "tesla"
    assert local.get("/session-log", params={"session_id": session_id}).status_code == 200
    assert local.get("/jobs/", params={"session_id": session_id}).json() == []
    archive = {"session_ids": [session_id], "operation": "archive"}
    (outcome,) = local.post("/sessions/bulk", json=archive).json()["outcomes"]
    assert (outcome["ok"], outcome["error"]) == (False, guard.REFUSAL)


# ---- jobs that go through all sessions ----


def test_background_jobs_leave_tesla_sessions_alone(local, drive, tmp_path):
    session_id = create(local, drive)
    before = snapshot(drive)

    assert fail_interrupted_imports(TestSessionLocal) == 0
    with TestSessionLocal() as db:
        list_orphaned_uploads(db, get_config())
        rules = [{"target": t, "disk_pct": 0} for t in ("raw_frames", "colmap_intermediates")]
        assert apply_policy(rules, execute=True, db=db)["candidates"] == []
    job_queue.claim_stale_jobs()

    assert local.get("/session-log", params={"session_id": session_id}).json() == []
    assert snapshot(drive) == before


def test_a_backup_that_leaves_this_machine_holds_no_private_record(tmp_path):
    database = tmp_path / "app.db"
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE tesla_captures (selection_json TEXT)")
        db.execute("INSERT INTO tesla_captures VALUES ('private-location-marker')")
    config_path = tmp_path / "config.yaml"
    config_path.write_text("{}")
    copied = []

    def keep_copy(argv, **_kwargs):
        shutil.copytree(argv[2], tmp_path / "sent")
        copied.append(argv[2])

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(artifact_backup.subprocess, "run", keep_copy)
        artifact_backup.create_backup(
            destination="rclone",
            artifacts=[],
            cfg=get_config(),
            config_path=config_path,
            database_path=database,
            backup_config={"rclone_remote": "remote:backups"},
        )

    assert copied
    sent = (tmp_path / "sent" / "database" / "app.db").read_bytes()
    assert b"private-location-marker" not in sent
    assert b"private-location-marker" in database.read_bytes()
    artifact_backup.verify_backup(tmp_path / "sent")


def test_a_restored_local_backup_brings_a_tesla_session_back(local, drive, probe, tmp_path):
    session_id = create(local, drive)
    inspect(local, session_id)
    before = capture(local, session_id)
    database = Path(test_engine.url.database)
    config_path = tmp_path / "config.yaml"
    config_path.write_text("{}")
    made = artifact_backup.create_backup(
        destination="local",
        artifacts=[],
        cfg=get_config(),
        config_path=config_path,
        local_destination=str(tmp_path / "backups"),
        database_path=database,
        backup_config={"local_destinations": [str(tmp_path / "backups")]},
    )
    assert local.delete(f"/sessions/{session_id}").status_code == 200

    (copy,) = (tmp_path / "backups" / made["snapshot_id"] / "database").iterdir()
    artifact_backup.copy_sqlite_database(copy, database)

    assert capture(local, session_id) == before


def test_a_restored_archive_cannot_claim_to_be_a_tesla_session(local):
    from backend.services.session_bundle import _create_session

    with TestSessionLocal() as db:
        session = _create_session(db, {"name": "forged", "source": "tesla"})
        assert session.source == "drone"


# ---- configuration ----


def test_media_roots_come_from_the_config_file_only(local, tmp_path, monkeypatch):
    path = tmp_path / "config.yaml"
    assert config.get_tesla_config(str(path))["media_roots"] == []
    path.write_text("tesla:\n  media_roots:\n    - /example/drive\n")
    assert config.get_tesla_config(str(path))["media_roots"] == ["/example/drive"]
    path.write_text("tesla:\n  dashsplat_dir: /opt/d\n  accepted_models: [org/model]\n")
    assert config.get_tesla_config(str(path)) == {"media_roots": []}  # an old file still starts
    for wrong in ("media_roots: /example/drive", "media_root: [/a]", "media_roots: [1]"):
        path.write_text(f"tesla:\n  {wrong}\n")
        with pytest.raises(config.ConfigError):
            config.get_tesla_config(str(path))

    from backend.routers import settings

    path.write_text("tesla:\n  media_roots:\n    - /example/drive\n")
    monkeypatch.setattr(settings, "CONFIG_PATH", str(path))
    assert local.get("/settings").json()["tesla"] == {"media_roots": ["/example/drive"]}
    for change in ({"tesla": {"media_roots": ["/"]}}, {"general": {"media_roots": ["/"]}}):
        assert local.patch("/settings", json=change).status_code == 422
    assert local.post("/settings/reset").json()["tesla"] == {"media_roots": ["/example/drive"]}
