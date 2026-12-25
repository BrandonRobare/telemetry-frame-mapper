"""The response shapes the Tesla screens rely on, with made-up clips and a stand-in ffprobe."""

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
    select,
)
from tests.backend.test_tesla_window import (  # noqa: F401
    drive,
    drives,
    made,
    measured,
    save,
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
        *("measurement_state", "window_saved"),
    }
    found = timing(local, session_id, digest)
    assert set(found) == {
        *("session_id", "digest", "state", "error", "job_id", "measurement", "duration_us"),
        *("max_window_us", "total_minutes", "offset", "minutes", "window", "scene_blocker"),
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
