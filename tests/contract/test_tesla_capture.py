"""What the Tesla screens rely on: response shapes, and saving, reloading and what goes wrong.

Made-up clips through the real API, with a stand-in ffprobe.
"""

# ruff: noqa: F811 - the fixtures are imported, then named as arguments

import pytest

from backend.services.tesla import store
from tests.backend.test_tesla_inventory import EVENT, FOUR, clips
from tests.backend.test_tesla_sessions import (  # noqa: F401
    capture,
    create,
    inspect,
    local,
    probe,
    roots,
    run_job,
    select,
)
from tests.backend.test_tesla_window import (  # noqa: F401
    base,
    drive,
    drives,
    film,
    made,
    measured,
    save,
    start,
    timing,
)

pytestmark = pytest.mark.contract

GROUP = {"folder", "event", "timestamp_text", "local_time", "partial", "missing_roles", "clips"}
CLIP = {"clip_id", "name", "role", "state", "message", "size_bytes"}


def test_capture_counts_every_minute_and_not_only_the_page(local, probe, roots, tmp_path):
    root = tmp_path / "media" / "TeslaCam"
    saved = root / "SavedClips" / EVENT
    clips(saved, stamp="2026-01-01_10-00-00", roles=FOUR)
    clips(saved, stamp="2026-01-01_10-01-00", roles=FOUR[:3])
    broken = clips(saved, stamp="2026-01-01_10-02-00", roles=FOUR)[0]
    probe.replies[broken.name] = "fail"
    (saved / "notes.mp4").write_bytes(b"x")
    session_id = create(local, root)

    empty = capture(local, session_id)
    assert (empty["total_groups"], empty["complete_groups"], empty["incomplete_groups"]) == (
        0,
        0,
        0,
    )

    inspect(local, session_id)
    found = capture(local, session_id, limit=1)

    assert (found["total_groups"], len(found["groups"])) == (3, 1)
    assert (found["complete_groups"], found["incomplete_groups"]) == (1, 1)
    assert set(found["groups"][0]) == GROUP
    assert set(found["groups"][0]["clips"][0]) == CLIP
    assert [set(q) for q in found["quarantine"]] == [{"clip_id", "name", "reason", "message"}]


def test_a_home_relative_location_is_accepted_as_it_is_configured(
    local, roots, monkeypatch, tmp_path
):
    monkeypatch.setenv("HOME", str(tmp_path / "media"))
    monkeypatch.setenv("USERPROFILE", str(tmp_path / "media"))
    monkeypatch.setattr(store, "get_tesla_config", lambda: {"media_roots": ["~/TeslaCam"]})
    clips(tmp_path / "media" / "TeslaCam", roles=FOUR)

    assert select(local, folder="~/TeslaCam").status_code == 200


def test_the_drive_timing_and_window_answers_hold_what_the_screen_needs(local, drive):
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    save(local, session_id, digest)

    (listed,) = drives(local, session_id)
    assert set(listed) == {
        *("digest", "folder", "event", "start_time", "minutes"),
        *("measurement_state", "window_saved", "scene_possible"),
    }
    found = timing(local, session_id, digest)
    assert set(found) == {
        *("session_id", "digest", "state", "error", "job_id", "measurement", "duration_us"),
        *("max_window_us", "max_scene_us", "total_minutes", "offset", "minutes"),
        *("cameras", "window", "window_blocker", "scene_blocker", "moving_cars_blocker"),
    }
    minute = found["minutes"][0]
    assert set(minute) == {"index", "start_us", "end_us", "placement", "cameras"}
    assert set(minute["cameras"][0]) == {
        *("role", "clip_id", "offset_us", "method", "residual_us", "drift_us"),
        *("counter_difference", "dropped_frames", "telemetry", "position_present"),
        *("reason", "reason_message", "estimates"),
    }
    assert set(found["window"]) == {
        *("start_us", "end_us", "status", "reasons", "holes", "eligibility", "digest"),
        *("measurement_current", "frames_stored"),
    }


def ready(local, drive) -> tuple[int, str, dict]:
    """A measured drive with a saved window."""
    session_id, digest = made(local, drive)
    measured(local, session_id, digest)
    saved = save(local, session_id, digest)
    assert saved.status_code == 200, saved.text
    return session_id, digest, saved.json()


def test_a_saved_window_is_there_on_reload(local, drive):
    session_id, digest, window = ready(local, drive)

    assert timing(local, session_id, digest)["window"] == window
    assert drives(local, session_id)[0]["window_saved"] is True


def test_a_stale_edit_is_refused_and_changes_nothing(local, drive):
    session_id, digest, window = ready(local, drive)

    refused = save(local, session_id, digest, 0, 2_000_000, seen="0" * 64)

    assert refused.status_code == 409 and "Reload" in refused.json()["detail"]
    assert timing(local, session_id, digest)["window"] == window


def test_a_drive_without_telemetry_can_be_read_and_says_why_it_is_blocked(
    local, roots, probe, tmp_path
):
    root = tmp_path / "media" / "TeslaCam"
    film(root, probe, telemetry=False)
    session_id, _, window = ready(local, root)

    assert capture(local, session_id)["total_groups"] == 1
    assert window["status"] == "blocked"
    assert all(r["code"] and r["message"] for r in window["reasons"])


def test_disconnected_media_keeps_what_was_stored_until_it_is_back(local, drive, tmp_path):
    session_id, digest, window = ready(local, drive)
    drive.rename(tmp_path / "unplugged")

    assert capture(local, session_id)["media_available"] is False
    assert timing(local, session_id, digest)["window"] == window
    measured(local, session_id, digest)
    assert timing(local, session_id, digest)["error"] == store.NOT_CONNECTED

    (tmp_path / "unplugged").rename(drive)
    assert capture(local, session_id)["media_available"] is True
    measured(local, session_id, digest)
    assert timing(local, session_id, digest)["state"] == "complete"


def test_a_second_start_is_refused(local, drive):
    chosen = select(local, folder=str(drive)).json()["selection_id"]
    body = {"selection_id": chosen, "name": "Drive"}
    session_id = local.post("/sessions/tesla", json=body).json()["id"]
    assert local.post("/sessions/tesla", json=body).status_code == 404

    first = local.post(f"{base(session_id)}/inspect")
    assert first.status_code == 202
    assert local.post(f"{base(session_id)}/inspect").status_code == 409
    run_job(first.json()["job_id"])

    digest = drives(local, session_id)[0]["digest"]
    assert start(local, session_id, digest).status_code == 202
    assert start(local, session_id, digest).status_code == 409


def test_a_cancelled_inspection_keeps_the_earlier_result_and_can_start_again(local, drive):
    session_id, _ = made(local, drive)
    before = capture(local, session_id)
    job_id = local.post(f"{base(session_id)}/inspect").json()["job_id"]

    assert local.post(f"/jobs/queue/{job_id}/cancel").status_code == 200

    after = capture(local, session_id)
    assert (after["inspection_state"], after["digest"]) == ("cancelled", before["digest"])
    assert after["groups"] == before["groups"]
    inspect(local, session_id)
    assert capture(local, session_id)["inspection_state"] == "complete"


def test_a_changed_file_is_not_measured_and_inspecting_again_drops_the_old_window(
    local, drive, probe
):
    session_id, digest, _ = ready(local, drive)
    film(drive, probe, first=7000)

    measured(local, session_id, digest)
    assert "inspect the capture again" in timing(local, session_id, digest)["error"]

    inspect(local, session_id)
    (found,) = drives(local, session_id)
    assert found["digest"] != digest and found["window_saved"] is False
    assert local.get(f"{base(session_id)}/drives/{digest}/timing").status_code == 404
