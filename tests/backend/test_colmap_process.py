"""#1209: COLMAP ends with the app, on a full disk and at its time limit."""

import json
import shutil
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

import psutil
import pytest
from PIL import Image as PILImage

from backend.db.models import Image, JobQueueEntry, Reconstruction
from backend.db.models import Session as SessionModel
from backend.services import colmap_process, job_queue
from backend.services.reconstruction import colmap, pipeline
from tests.conftest import TestSessionLocal

SLEEP = [sys.executable, "-c", "import sys, time; print('busy', file=sys.stderr, flush=True); "
         "time.sleep(60)"]
REAL_POPEN = subprocess.Popen


def wait_for(done):
    deadline = time.monotonic() + 20
    while not done():
        assert time.monotonic() < deadline
        time.sleep(0.02)


@pytest.fixture()
def record(tmp_path, monkeypatch):
    monkeypatch.setattr(job_queue, "_lock_path", lambda: tmp_path / "jobq-worker.lock")
    return tmp_path / "colmap-process.json"


@pytest.fixture()
def children(monkeypatch):
    """Every COLMAP command becomes a long sleep; whatever is left is ended."""
    started = []

    def popen(argv, **kwargs):
        if "--database_path" not in argv:  # the app also asks what this COLMAP can do
            return REAL_POPEN(argv, **kwargs)
        started.append(REAL_POPEN(SLEEP, **kwargs))
        return started[-1]

    monkeypatch.setattr(colmap_process.subprocess, "Popen", popen)
    yield started
    for child in started:
        if child.poll() is None:
            child.kill()
            child.wait()


@pytest.fixture()
def run(db_session, tmp_path):
    """A queued drone run of one photo."""
    photo = tmp_path / "a.jpg"
    PILImage.new("RGB", (8, 6)).save(photo)
    session = SessionModel(name="June", folder_path=str(tmp_path), photo_count=1, usable_count=1)
    db = db_session
    db.add(session)
    db.flush()
    img = Image(session_id=session.id, filename="a.jpg", filepath=str(photo), usable=True)
    rec = Reconstruction(session_id=session.id, preset="quick", status="pending", frames_used=1)
    db.add_all([img, rec])
    db.commit()
    payload = {"preset": "quick", "colmap_dir": str(tmp_path / "colmap"), "image_ids": [img.id]}
    entry = job_queue.enqueue(job_queue.RECONSTRUCTION, rec.id, payload=payload)
    return SimpleNamespace(rec=rec.id, job=entry.id, logs=tmp_path / "colmap" / "logs")


def state(run):
    with TestSessionLocal() as db:
        rec, job = db.get(Reconstruction, run.rec), db.get(JobQueueEntry, run.job)
        return rec.status, rec.error_msg, job.status


def test_closing_the_app_ends_colmap_and_says_so(run, record, children):
    assert job_queue.start_worker()
    try:
        wait_for(lambda: children and record.exists())
        assert json.loads(record.read_text())["pid"] == children[0].pid
    finally:
        job_queue.shutdown_worker()

    assert children[0].poll() is not None and len(children) == 1
    assert not record.exists()
    assert state(run) == ("failed", job_queue.ORPHANED_BY_RESTART, "failed")


def test_a_cancel_returns_once_colmap_is_gone(run, record, children, monkeypatch):
    monkeypatch.setattr(pipeline, "SessionLocal", TestSessionLocal)
    assert job_queue.start_worker()
    try:
        wait_for(lambda: children)
        pipeline.cancel_reconstruction(run.rec)
        assert children[0].poll() is not None
        wait_for(lambda: run.job not in job_queue.executing_job_ids())
    finally:
        job_queue.shutdown_worker()

    assert state(run) == ("cancelled", "Cancelled by user", "cancelled")


def test_closing_the_app_leaves_a_remote_run_alone(run, record, monkeypatch):
    started, released, seen = threading.Event(), threading.Event(), []

    def handler(entry, _db, cancel):
        started.set()
        released.wait(20)
        seen.append(cancel.is_set())

    monkeypatch.setitem(job_queue._handlers, job_queue.RECONSTRUCTION, handler)
    with TestSessionLocal() as db:
        db.get(Reconstruction, run.rec).status = "running_remote"
        db.commit()
    assert job_queue.start_worker()
    try:
        assert started.wait(20)
    finally:
        job_queue.shutdown_worker()
        released.set()
    wait_for(lambda: run.job not in job_queue.executing_job_ids())
    assert seen == [False]


@pytest.mark.parametrize("same", [True, False])
def test_the_next_start_ends_only_the_process_it_noted(record, same):
    child = REAL_POPEN(SLEEP, stderr=subprocess.DEVNULL)
    try:
        started = psutil.Process(child.pid).create_time()
        noted = {"pid": child.pid, "started": started if same else started - 100}
        record.write_text(json.dumps(noted))

        colmap_process.end_leftover()

        assert (child.poll() is not None) is same
        assert not record.exists()
    finally:
        child.kill()
        child.wait()


@pytest.mark.parametrize("text", [None, "", "[]", '{"pid": 4194303, "started": 1}'])
def test_a_start_without_a_leftover_is_quiet(record, text):
    if text is not None:
        record.write_text(text)
    colmap_process.end_leftover()
    assert not record.exists()


def test_a_script_outside_the_app_leaves_its_note_alone(record, tmp_path):
    argv = [sys.executable, "--version"]
    for note in (None, "the app's own"):
        if note:
            record.write_text(note)
        colmap_process.run_step("feature extraction", argv, tmp_path / "logs", lambda: None)
        assert (record.read_text() if record.exists() else None) == note


def test_a_full_disk_ends_the_step_and_keeps_its_log(tmp_path, children, monkeypatch):
    log = tmp_path / "logs" / "feature_extractor.log"

    def usage(_folder):
        full = log.exists() and log.read_text()
        return SimpleNamespace(free=0 if full else 10**12)

    monkeypatch.setattr(shutil, "disk_usage", usage)
    with pytest.raises(RuntimeError, match="less than 2 GB of free space"):
        colmap._run_colmap(tmp_path, lambda *_: None, threading.Event())

    assert children[0].poll() is not None and len(children) == 1
    assert "busy" in log.read_text()


def test_a_step_ends_at_its_time_limit(tmp_path, children, monkeypatch):
    monkeypatch.setattr(colmap_process, "get_step_limit_s", lambda: 0.2)
    with pytest.raises(RuntimeError, match="colmap_step_timeout_hours"):
        colmap._run_colmap(tmp_path, lambda *_: None, threading.Event())
    assert children[0].poll() is not None and len(children) == 1
