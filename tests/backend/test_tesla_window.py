"""The drives of a Tesla session, their measured timing and the saved window.

Made-up clips with made-up telemetry, a stand-in ffprobe, no real footage and no real processes.
"""

# ruff: noqa: F811 - the fixtures are imported, then named as arguments

import json
import logging
import random
import sqlite3
import threading
import zlib
from dataclasses import replace
from datetime import UTC, datetime
from functools import cache

import pytest
from fastapi.testclient import TestClient

from backend.db.models import JobQueueEntry, TeslaCapture, TeslaDrive
from backend.db.models import Session as SessionModel
from backend.main import app
from backend.services import artifact_backup, job_queue
from backend.services.tesla import inventory, measure, store, sync
from backend.services.tesla.telemetry import EvidenceError
from tests.backend import test_tesla_sync as world_of
from tests.backend.test_tesla_sessions import (  # noqa: F401
    capture,
    create,
    inspect,
    local,
    probe,
    roots,
    run_job,
)
from tests.backend.test_tesla_telemetry import LATITUDE, LONGITUDE, clip_file, message, packet
from tests.conftest import TestSessionLocal

pytestmark = pytest.mark.integration

FRAMES = 200
FIRST = "2026-01-02_03-00-00"
SECOND = "2026-01-02_03-01-00"
LATER = "2026-01-02_05-00-00"  # another drive: far more than the spacing of minute files


@cache
def packets(first: int, telemetry: bool) -> tuple[bytes, ...]:
    """The same moments for every camera: a counter and values that change all the time."""
    if not telemetry:
        return tuple(packet() for _ in range(FRAMES))
    noise = random.Random(first)
    speed, steering, out = 12.0, 0.0, []
    for n in range(FRAMES):
        speed += noise.uniform(-0.6, 0.6)
        steering += noise.uniform(-4, 4)
        values = {"sequence": first + n, "speed": speed, "steering": steering}
        values |= {"latitude": LATITUDE, "longitude": LONGITUDE}
        out.append(packet(message(**values)))
    return tuple(out)


def film(root, probe, stamp=FIRST, first=1000, telemetry=True, roles=world_of.FOUR):
    for role in roles:
        path = root / "RecentClips" / f"{stamp}-{role}.mp4"
        pts = [n * 277 for n in range(FRAMES)]
        probe.replies[path.name] = clip_file(path, packets(first, telemetry), pts)


@pytest.fixture
def drive(roots, probe, tmp_path):
    root = tmp_path / "media" / "TeslaCam"
    film(root, probe)
    film(root, probe, SECOND, first=3200)
    return root


def base(session_id: int) -> str:
    return f"/sessions/{session_id}/tesla"


def drives(client, session_id: int) -> list[dict]:
    response = client.get(f"{base(session_id)}/drives")
    assert response.status_code == 200, response.text
    return response.json()["drives"]


def made(client, root) -> tuple[int, str]:
    """An inspected session and the digest of its first drive."""
    session_id = create(client, root)
    inspect(client, session_id)
    return session_id, drives(client, session_id)[0]["digest"]


def timing(client, session_id: int, digest: str, **params) -> dict:
    response = client.get(f"{base(session_id)}/drives/{digest}/timing", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def start(client, session_id: int, digest: str):
    return client.post(f"{base(session_id)}/drives/{digest}/timing")


def measured(client, session_id: int, digest: str) -> int:
    started = start(client, session_id, digest)
    assert started.status_code == 202, started.text
    run_job(started.json()["job_id"])
    return started.json()["job_id"]


def save(client, session_id: int, digest: str, start_us=0, end_us=4_000_000, seen=None):
    seen = seen or timing(client, session_id, digest)["measurement"]
    body = {"start_us": start_us, "end_us": end_us, "measurement": seen}
    return client.patch(f"{base(session_id)}/drives/{digest}/window", json=body)


def row(session_id: int, digest: str) -> TeslaDrive | None:
    with TestSessionLocal() as db:
        found = db.get(TeslaDrive, (session_id, digest))
        if found is not None:
            _ = found.evidence, found.alignments, found.window_report  # load the deferred ones
        return found


def change(session_id: int, digest: str, **values) -> None:
    with TestSessionLocal() as db:
        found = db.get(TeslaDrive, (session_id, digest))
        for name, value in values.items():
            setattr(found, name, value)
        db.commit()


# ---- what a drive is ----


def manifest_of(root) -> inventory.CaptureManifest:
    return inventory.inspect_capture(root)


def test_a_drive_keeps_its_digest_whatever_else_is_selected(drive, probe):
    (alone,) = sync.split_drives(manifest_of(drive))
    film(drive, probe, LATER)
    (drive / "RecentClips" / "notes.mp4").write_bytes(b"x")  # set aside, in no drive
    both = manifest_of(drive)

    first, second = sync.split_drives(both)
    assert both.quarantine and first.quarantine == ()
    assert first.digest == alone.digest != second.digest
    assert [len(d.groups) for d in (first, second)] == [2, 1]
    with pytest.raises(sync.SeveralDrives):
        sync.align_window(both, 0, 1)

    film(drive, probe, LATER, first=9000)  # one drive's files change
    again = sync.split_drives(manifest_of(drive))
    assert again[0].digest == first.digest and again[1].digest != second.digest


def test_pillars_in_another_drive_do_not_change_this_one(drive, probe):
    (alone,) = sync.split_drives(manifest_of(drive))
    film(drive, probe, LATER, roles=inventory.ROLES)
    assert sync.split_drives(manifest_of(drive))[0].digest == alone.digest


def test_a_stored_manifest_comes_back_with_its_digest(drive, probe):
    original = manifest_of(drive)
    stored = json.loads(zlib.decompress(store.pack_manifest(original)))
    assert inventory.CaptureManifest.from_dict(stored) == original
    stored["groups"][0]["clips"][0]["video"]["pts"][5] += 1
    with pytest.raises(ValueError, match="digest"):
        inventory.CaptureManifest.from_dict(stored)


# ---- alignments computed once ----


def test_a_window_is_the_same_with_alignments_computed_earlier():
    world = world_of.World()
    manifest, evidence = world_of.capture(world, *world_of.minutes(3, length=300))
    found, clocks = sync.align_groups(manifest, evidence)
    stored = sync.Alignments.from_json(json.loads(json.dumps(found.to_json())))
    kept = {c.clip_id: sync.ClipEvidence.decode(c.encode()) for c in evidence.clips}
    assert kept[evidence.clips[0].clip_id] == evidence.clips[0]
    assert len(clocks) == 3

    for start_us, end_us in ((0, 5_000_000), (7_000_000, 12_000_000), (0, clocks[-1].start_us)):
        fresh = sync.align_window(manifest, start_us, end_us, evidence=evidence)
        wanted = sync.window_clips(manifest, stored, start_us, end_us)
        some = sync.Evidence(manifest.digest, tuple(kept[c] for c in wanted))
        again = sync.align_window(manifest, start_us, end_us, evidence=some, alignments=stored)
        assert again.to_json() == fresh.to_json()


def test_alignments_of_other_evidence_are_refused():
    world = world_of.World()
    manifest, evidence = world_of.capture(world, world_of.four(length=300))
    found, _ = sync.align_groups(manifest, evidence)
    first = evidence.clips[0]
    other = replace(evidence, clips=(replace(first, motion=None), *evidence.clips[1:]))
    partial = replace(evidence, clips=evidence.clips[1:])
    elsewhere = replace(found, manifest_digest="0" * 64)
    for given, alignments in (
        (other, found),
        (partial, found),
        (None, found),
        (evidence, elsewhere),
    ):
        with pytest.raises(EvidenceError):
            sync.align_window(manifest, 0, 1_000_000, evidence=given, alignments=alignments)
    with pytest.raises(EvidenceError):
        sync.window_clips(manifest, elsewhere, 0, 1)


# ---- measure, save, read back ----


def test_measure_save_and_read_back_without_anything_private(local, drive, probe, tmp_path, caplog):
    with caplog.at_level(logging.DEBUG):
        session_id, digest = made(local, drive)
        (listed,) = drives(local, session_id)
        assert (listed["folder"], listed["minutes"]) == ("RecentClips", 2)
        assert listed["start_time"] == "2026-01-02T03:00:00"
        assert (listed["measurement_state"], listed["window_saved"]) == ("not_measured", False)
        before = timing(local, session_id, digest)
        assert (before["measurement"], before["minutes"], before["window"]) == (None, [], None)

        job_id = measured(local, session_id, digest)
        found = timing(local, session_id, digest, limit=1)
        assert (found["state"], found["total_minutes"], len(found["minutes"])) == ("complete", 2, 1)
        cameras = {c["role"]: c for c in found["minutes"][0]["cameras"]}
        assert set(cameras) == set(world_of.FOUR)
        back = cameras["back"]
        assert (back["offset_us"], back["reason"], back["counter_difference"]) == (0, None, 0)
        assert back["position_present"] is True and back["telemetry"] == {"usable": FRAMES}
        assert {e["method"] for e in back["estimates"]} >= {"sequence", "telemetry", "clip_end"}
        second = timing(local, session_id, digest, offset=1)["minutes"]
        assert [m["placement"] for m in second] == ["filename"]
        # Where each minute ends, so that a gap before the next one can be seen.
        assert 0 < found["minutes"][0]["end_us"] <= second[0]["start_us"]
        assert second[0]["end_us"] == found["duration_us"]
        assert found["duration_us"] > 60_000_000

        saved = save(local, session_id, digest)
        assert saved.status_code == 200, saved.text
        window = saved.json()
        assert (window["status"], window["start_us"], window["end_us"]) == ("ready", 0, 4_000_000)
        assert window["measurement_current"] and window["frames_stored"]
        assert {h["role"]: h["holes"] for h in window["holes"]} == dict.fromkeys(world_of.FOUR, [])
        assert {e["solver"]: e["eligible"] for e in window["eligibility"]}["visual_rig"]
        assert timing(local, session_id, digest)["window"] == window
        assert drives(local, session_id)[0]["window_saved"] is True
        job = local.get(f"/jobs/queue/{job_id}").json()

    seen = json.dumps([listed, found, window, job, local.get("/jobs/queue").json()]) + caplog.text
    for private in (str(tmp_path), "TeslaCam", str(LATITUDE)[:6], str(LONGITUDE)[:6], "latitude"):
        assert private not in seen
    for key in ('"pts', '"pairing"', '"segments"', '"times"'):
        assert key not in seen

    kept = row(session_id, digest)
    report = json.loads(zlib.decompress(kept.window_report))
    assert report["digest"] == kept.window_digest == window["digest"]
    assert (kept.window_start_us, kept.window_end_us) == (0, 4_000_000)
    assert report["cameras"][0]["segments"] and report["pairing"]


def test_a_window_is_saved_with_the_drive_unplugged(local, drive, probe, tmp_path):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    drive.rename(tmp_path / "unplugged")
    runs = len(probe.runs)

    assert save(local, session_id, digest).status_code == 200
    assert len(probe.runs) == runs
    measured(local, session_id, digest)
    failed = timing(local, session_id, digest)
    assert (failed["state"], failed["error"]) == ("failed", store.NOT_CONNECTED)
    assert failed["measurement"] and failed["window"]  # the earlier result stays


def test_a_drive_pulled_during_the_measurement_stores_nothing(local, drive, probe, tmp_path):
    session_id, digest = made(local, drive)
    probe.on_start = lambda _: drive.exists() and drive.rename(tmp_path / "pulled")
    measured(local, session_id, digest)
    failed = timing(local, session_id, digest)
    assert (failed["state"], failed["error"]) == ("failed", store.NOT_CONNECTED)
    assert failed["measurement"] is None and row(session_id, digest).evidence is None


def test_a_changed_clip_fails_without_naming_it(local, drive, probe, tmp_path):
    session_id, digest = made(local, drive)
    film(drive, probe, first=5000)
    job_id = measured(local, session_id, digest)
    error = local.get(f"/jobs/queue/{job_id}").json()["error_msg"]
    assert "inspect the capture again" in error and "TeslaCam" not in error


def test_an_unexpected_failure_keeps_only_its_type(local, drive, probe, monkeypatch, caplog):
    session_id, digest = made(local, drive)

    def broken(*_args, **_kwargs):
        raise OSError(5, "boom", str(drive))

    monkeypatch.setattr(sync, "collect_evidence", broken)
    with caplog.at_level(logging.DEBUG):
        measured(local, session_id, digest)
    assert timing(local, session_id, digest)["error"] == "The measurement failed (OSError)."
    assert str(drive) not in caplog.text


# ---- one job at a time, cancellation, restart ----


def test_measuring_and_inspecting_exclude_each_other_and_block_a_delete(local, drive, probe):
    session_id, digest = made(local, drive)
    job_id = start(local, session_id, digest).json()["job_id"]
    assert start(local, session_id, digest).status_code == 409
    assert local.post(f"{base(session_id)}/inspect").status_code == 409
    assert timing(local, session_id, digest)["state"] == "pending"
    refused = local.delete(f"/sessions/{session_id}")
    assert refused.status_code == 409 and "measured" in refused.json()["detail"]

    assert local.post(f"/jobs/queue/{job_id}/cancel").status_code == 200
    assert timing(local, session_id, digest)["state"] == "cancelled"
    assert local.post(f"{base(session_id)}/inspect").status_code == 202
    assert start(local, session_id, digest).status_code == 409


def test_two_drives_can_wait_at_once_and_only_one_of_two_connections_wins(local, drive, probe):
    film(drive, probe, LATER)
    session_id = create(local, drive)
    inspect(local, session_id)
    first, second = (d["digest"] for d in drives(local, session_id))
    assert start(local, session_id, first).status_code == 202
    for _ in range(10):
        barrier, won = threading.Barrier(2), []

        def claim(barrier=barrier, won=won):
            with TestSessionLocal() as db:
                barrier.wait()
                won.append(measure.start(db, session_id, second))

        threads = [threading.Thread(target=claim) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        assert len(won) == 2
        (job_id,) = [w for w in won if w is not None]
        assert job_queue.cancel_job(job_id)


@pytest.mark.parametrize("when", ["while reading", "as it finished"])
def test_a_cancelled_measurement_stores_nothing(local, drive, probe, monkeypatch, when):
    session_id, digest = made(local, drive)
    job_id = start(local, session_id, digest).json()["job_id"]
    if when == "while reading":
        probe.on_start = lambda _: job_queue.cancel_job(job_id)
    else:
        real = sync.align_groups

        def then_cancel(manifest, evidence, **_kwargs):
            found = real(manifest, evidence)
            with TestSessionLocal() as db:
                db.get(JobQueueEntry, job_id).status = "cancelled"
                db.commit()
            return found

        monkeypatch.setattr(sync, "align_groups", then_cancel)
    run_job(job_id)
    found = timing(local, session_id, digest)
    assert (found["state"], found["measurement"]) == ("cancelled", None)
    assert row(session_id, digest).evidence is None


def test_a_measurement_cut_off_by_a_restart_can_be_started_again(local, drive, probe):
    session_id, digest = made(local, drive)
    job_id = start(local, session_id, digest).json()["job_id"]
    with TestSessionLocal() as db:
        assert job_queue._claim_pending(db, job_id, datetime.now(UTC))
    assert job_queue.claim_stale_jobs() == 1
    found = timing(local, session_id, digest)
    assert found["state"] == "interrupted" and "Start it again" in found["error"]
    measured(local, session_id, digest)
    assert timing(local, session_id, digest)["state"] == "complete"


# ---- inspecting again ----


def test_inspecting_again_keeps_unchanged_drives_and_drops_the_rest(local, drive, probe):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    saved = save(local, session_id, digest).json()

    film(drive, probe, LATER)
    inspect(local, session_id)
    assert [d["measurement_state"] for d in drives(local, session_id)] == [
        "complete",
        "not_measured",
    ]
    assert timing(local, session_id, digest)["window"] == saved

    film(drive, probe, first=7000)
    inspect(local, session_id)
    assert row(session_id, digest) is None
    assert local.get(f"{base(session_id)}/drives/{digest}/timing").status_code == 404
    assert start(local, session_id, digest).status_code == 404
    assert save(local, session_id, digest, seen="x").status_code == 404


def test_deleting_the_session_and_leaving_the_machine_remove_the_evidence(
    local, drive, probe, tmp_path
):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    copy = tmp_path / "copy.db"
    with sqlite3.connect(copy) as db:
        db.execute("CREATE TABLE tesla_drives (evidence BLOB)")
        db.execute("INSERT INTO tesla_drives VALUES ('private-location-marker')")
    artifact_backup._strip_tesla_captures(copy)
    assert b"private-location-marker" not in copy.read_bytes()

    assert local.delete(f"/sessions/{session_id}").status_code == 200
    with TestSessionLocal() as db:
        assert db.query(TeslaDrive).count() == 0


# ---- saving a window ----


def test_a_measurement_that_is_no_longer_current_is_refused(local, drive, probe, monkeypatch):
    session_id, digest = made(local, drive)
    assert save(local, session_id, digest, seen="x").status_code == 409  # not measured yet
    measured(local, session_id, digest)
    assert save(local, session_id, digest, seen="0" * 64).status_code == 409

    seen = timing(local, session_id, digest)["measurement"]
    real = sync.align_window

    def measured_again_meanwhile(*args, **kwargs):
        change(session_id, digest, measurement="0" * 64)
        return real(*args, **kwargs)

    monkeypatch.setattr(sync, "align_window", measured_again_meanwhile)
    assert save(local, session_id, digest, seen=seen).status_code == 409
    assert row(session_id, digest).window_report is None


@pytest.mark.parametrize(
    ("start_us", "end_us", "words"),
    [
        (5, 5, "empty"),
        (10, 5, "reversed"),
        (-1, 5, "outside"),
        (0, 10**18, "longer than 5 minutes"),
        (0, 200_000_000, "outside"),
    ],
)
def test_a_bad_range_is_explained(local, drive, probe, start_us, end_us, words):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    refused = save(local, session_id, digest, start_us, end_us)
    assert refused.status_code == 422 and words in refused.json()["detail"]


def test_two_saves_at_once_leave_one_whole_window(local, drive, probe):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    seen = timing(local, session_id, digest)["measurement"]
    ends, answers = (1_000_000, 3_000_000), []
    barrier = threading.Barrier(2)

    def one(end_us):
        client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))
        barrier.wait()
        answers.append(save(client, session_id, digest, 0, end_us, seen).status_code)

    threads = [threading.Thread(target=one, args=(end,)) for end in ends]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert answers == [200, 200]
    kept = row(session_id, digest)
    report = json.loads(zlib.decompress(kept.window_report))
    assert report["end_us"] == kept.window_end_us in ends
    assert report["digest"] == kept.window_digest


def test_a_window_from_an_earlier_measurement_is_marked(local, drive, probe, monkeypatch):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    save(local, session_id, digest)
    monkeypatch.setattr(
        sync, "_METHODS", {**sync._METHODS, "motion": lambda *_: (None, None, "no")}
    )
    measured(local, session_id, digest)
    assert timing(local, session_id, digest)["window"]["measurement_current"] is False


# ---- damaged, unreadable and other sessions ----


@pytest.mark.parametrize(
    "damage",
    [
        {"alignments": b"damaged"},
        {"alignments": zlib.compress(b"{}")},
        {"sync_version": 99},
        {"window_report": b"damaged"},
        {"window_report": zlib.compress(b"[]")},
        {"evidence": b"damaged" * 1000},
    ],
    ids=["not zlib", "other JSON", "another version", "window", "window JSON", "evidence"],
)
def test_damaged_stored_data_is_never_a_server_error(local, drive, probe, damage):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    seen = timing(local, session_id, digest)["measurement"]
    assert save(local, session_id, digest).status_code == 200
    change(session_id, digest, **damage)

    found = timing(local, session_id, digest)
    saved = save(local, session_id, digest, seen=seen)
    drives(local, session_id)
    if "window_report" in damage:
        assert found["window"] is None and saved.status_code == 200
    else:
        assert saved.status_code == 409 and "Measure this drive again" in saved.json()["detail"]
    if "alignments" in damage or "sync_version" in damage:
        assert (found["state"], found["measurement"]) == ("measure_again", None)


def test_decompression_is_bounded():
    with pytest.raises(ValueError, match="too large"):
        measure._unpack(zlib.compress(bytes(10_000)), 100)


@pytest.mark.parametrize("stored", [b"damaged", zlib.compress(b'{"groups": 1}')])
def test_an_unreadable_manifest_asks_for_a_new_inspection(local, drive, probe, stored):
    session_id, digest = made(local, drive)
    with TestSessionLocal() as db:
        db.get(TeslaCapture, session_id).manifest = stored
        db.commit()
    for response in (
        local.get(f"{base(session_id)}/drives"),
        local.get(f"{base(session_id)}/drives/{digest}/timing"),
        start(local, session_id, digest),
        save(local, session_id, digest, seen="x"),
    ):
        assert response.status_code == 409 and "Inspect" in response.json()["detail"]
    assert local.get(f"{base(session_id)}/runner").status_code == 200


def test_before_an_inspection_there_are_no_drives(local, drive):
    session_id = create(local, drive)
    assert drives(local, session_id) == []


def test_a_drive_without_telemetry_is_measured_and_blocked(local, roots, probe, tmp_path):
    root = tmp_path / "media" / "TeslaCam"
    film(root, probe, telemetry=False)
    session_id, digest = made(local, root)
    measured(local, session_id, digest)
    (minute,) = timing(local, session_id, digest)["minutes"]
    back = next(c for c in minute["cameras"] if c["role"] == "back")
    assert back["offset_us"] is None and back["reason_message"].endswith(".")
    assert back["position_present"] is False and back["telemetry"] == {"missing": FRAMES}
    window = save(local, session_id, digest).json()
    assert window["status"] == "blocked" and window["reasons"]
    assert {h["role"]: h["holes"] for h in window["holes"]}["back"] is None


def test_a_drone_session_has_none_of_this(local):
    with TestSessionLocal() as db:
        session = SessionModel(name="drone")
        db.add(session)
        db.commit()
        session_id = session.id
    url = f"{base(session_id)}/drives"
    for response in (
        local.get(url),
        local.get(f"{url}/x/timing"),
        local.post(f"{url}/x/timing"),
        local.patch(f"{url}/x/window", json={"start_us": 0, "end_us": 1, "measurement": "x"}),
        local.get(f"{base(session_id)}/runner"),
    ):
        assert response.status_code == 409, response.text


def test_another_sessions_drive_cannot_be_read_or_changed(local, drive, probe, tmp_path):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    window = save(local, session_id, digest).json()
    other = tmp_path / "media" / "Other"
    film(other, probe, LATER)
    second, _ = made(local, other)

    url = f"{base(second)}/drives/{digest}"
    seen = timing(local, session_id, digest)["measurement"]
    body = {"start_us": 0, "end_us": 1_000_000, "measurement": seen}
    for response in (
        local.get(f"{url}/timing"),
        local.post(f"{url}/timing"),
        local.patch(f"{url}/window", json=body),
        local.post(f"{url}/scene"),
    ):
        assert response.status_code == 404, response.text
    assert timing(local, session_id, digest)["window"] == window


def test_a_page_from_elsewhere_cannot_measure_or_save(local, drive, probe):
    session_id, digest = made(local, drive)
    url = f"{base(session_id)}/drives/{digest}"
    headers = {"origin": "http://elsewhere.example"}
    body = {"start_us": 0, "end_us": 1, "measurement": "x"}
    assert local.post(f"{url}/timing", headers=headers).status_code == 403
    assert local.patch(f"{url}/window", json=body, headers=headers).status_code == 403


# ---- the runner ----


def test_the_runner_answer_is_about_the_installation_and_only_for_this_machine(
    local, drive, probe, monkeypatch, tmp_path
):
    from backend.services.tesla import runner

    session_id, _ = made(local, drive)
    folder = tmp_path / "private-install"
    monkeypatch.setattr(runner, "load_runner_config", lambda: runner.RunnerConfig(str(folder)))
    url = f"{base(session_id)}/runner"
    found = local.get(url)
    assert found.status_code == 200, found.text
    body = found.json()
    assert set(body) == {"usable", "blockers"} and body["usable"] is False
    assert all(set(b) == {"code", "message", "remedy"} for b in body["blockers"])
    codes = {b["code"] for b in body["blockers"]}
    assert codes & {"folder_missing", "platform"}
    assert not codes & set(runner.WINDOW_REMEDIES)
    assert str(tmp_path) not in found.text

    elsewhere = TestClient(app, base_url="http://localhost", client=("192.0.2.1", 1))
    assert elsewhere.get(url).status_code == 403
