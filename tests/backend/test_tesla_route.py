"""The route of a drive's saved window.

Made-up clips with made-up telemetry at places in the open ocean, a stand-in ffprobe.
"""

# ruff: noqa: F811 - the fixtures are imported, then named as arguments

import logging
import math
import shutil

import pytest

from backend import main
from backend.services.tesla import route as route_service
from backend.services.tesla.telemetry import Sample, SampleStatus
from tests.backend.test_tesla_sessions import (  # noqa: F401
    create,
    inspect,
    local,
    probe,
    roots,
)
from tests.backend.test_tesla_telemetry import clip_file, message, packet
from tests.backend.test_tesla_window import FIRST, SECOND, base, change, drives, measured, save

pytestmark = pytest.mark.integration

LAT, LON = -41.25, -123.5  # open ocean
STEP = 277  # ticks of 1/10000 s between frames
STEP_US = STEP * 100
EARTH_M = 6_371_000


def north(metres: float) -> float:
    return LAT + math.degrees(metres / EARTH_M)


def going(count=200, *, first_m=0.0, **values) -> list[dict]:
    """Frames of a car heading north at 10 m/s."""
    out = []
    for n in range(count):
        here = {"latitude": north(first_m + n * 10 * STEP_US / 1e6), "longitude": LON}
        out.append(here | {"speed": 10.0, "heading": 0.5, "gear": 1} | values)
    return out


def film(root, probe, frames, stamp=FIRST, first=1000):
    """A front camera only. A frame that is None carries no telemetry."""
    path = root / "RecentClips" / f"{stamp}-front.mp4"
    packets = [
        packet() if values is None else packet(message(sequence=first + n, **values))
        for n, values in enumerate(frames)
    ]
    probe.replies[path.name] = clip_file(path, packets, [n * STEP for n in range(len(frames))])


@pytest.fixture
def root(roots, probe, tmp_path):
    return tmp_path / "media" / "TeslaCam"


def ready(client, root, start_us=0, end_us=5_000_000) -> tuple[int, str]:
    """An inspected, measured session with a saved window."""
    session_id = create(client, root)
    inspect(client, session_id)
    digest = drives(client, session_id)[0]["digest"]
    measured(client, session_id, digest)
    saved = save(client, session_id, digest, start_us, end_us)
    assert saved.status_code == 200, saved.text
    return session_id, digest


def ask(client, session_id: int, digest: str):
    return client.get(f"{base(session_id)}/drives/{digest}/route")


def route(client, session_id: int, digest: str) -> dict:
    response = ask(client, session_id, digest)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def all_samples(found: dict) -> list[dict]:
    return [s for segment in found["segments"] for s in segment["samples"]]


def test_without_a_window_the_answer_is_empty_and_says_so(local, root, probe):
    film(root, probe, going())
    session_id = create(local, root)
    inspect(local, session_id)
    found = route(local, session_id, drives(local, session_id)[0]["digest"])
    assert found["state"] == "no_window"
    assert "window" in found["message"]
    assert found["segments"] == [] and found["start_us"] is None


def test_the_route_is_metres_from_the_first_position_and_no_coordinates(local, root, probe, caplog):
    film(root, probe, going())
    with caplog.at_level(logging.DEBUG):
        made = ready(local, root)
        found = route(local, *made)
    assert (found["state"], found["has_position"], found["gaps"]) == ("ok", True, [])
    (segment,) = found["segments"]
    samples = segment["samples"]
    assert samples[0] == {
        "t_us": 0, "speed_mps": 10.0, "heading_deg": 0.5, "gear": "drive",
        "east_m": 0.0, "north_m": 0.0,
    }  # fmt: skip
    last = samples[-1]
    assert last["t_us"] == 180 * STEP_US  # the last frame before 5 s
    assert last["north_m"] == pytest.approx(10 * last["t_us"] / 1e6, abs=0.02)
    assert last["east_m"] == 0
    times = [s["t_us"] for s in samples]
    assert all(b - a >= 200_000 for a, b in zip(times[:-2], times[1:-1], strict=True))
    assert len(samples) <= 27
    assert (segment["start_us"], segment["end_us"]) == (0, 5_000_000)
    text = ask(local, *made).text + caplog.text
    for secret in ("latitude", "longitude", "41.2", "123.5"):
        assert secret not in text


def test_missing_observations_start_a_new_segment(local, root, probe):
    frames = going()
    frames[60:120] = [None] * 60  # 1.7 s
    frames[150:160] = [None] * 10  # a quarter of a second
    film(root, probe, frames)
    film(root, probe, going(first_m=600), SECOND, first=3200)  # 55 s later
    found = route(local, *ready(local, root, 0, 65_000_000))
    first, second, third = found["segments"]
    assert first["samples"][-1]["t_us"] == 59 * STEP_US
    assert second["samples"][0]["t_us"] == 120 * STEP_US
    assert found["gaps"] == [
        [first["end_us"], second["start_us"]],
        [second["end_us"], third["start_us"]],
    ]
    assert first["end_us"] == 60 * STEP_US
    assert third["start_us"] - second["end_us"] > 40_000_000


def test_a_window_keeps_to_its_times_and_reports_what_is_missing_at_its_ends(local, root, probe):
    frames = going()
    frames[:60] = [None] * 60
    frames[150:] = [None] * 50
    film(root, probe, frames)
    found = route(local, *ready(local, root, 0, 5_500_000))
    (segment,) = found["segments"]
    assert found["gaps"] == [[0, segment["start_us"]], [segment["end_us"], 5_500_000]]
    session_id, digest = ready(local, root, 2_000_000, 3_000_000)
    found = route(local, session_id, digest)
    assert (found["start_us"], found["end_us"], found["gaps"]) == (2_000_000, 3_000_000, [])
    assert all(2_000_000 <= s["t_us"] < 3_000_000 for s in all_samples(found))


def test_a_jump_that_no_car_makes_is_not_joined(local, root, probe):
    film(root, probe, going(100) + going(100, first_m=5000))
    found = route(local, *ready(local, root))
    assert [len(found["segments"]), found["gaps"]] == [2, []]
    assert found["segments"][1]["samples"][0]["north_m"] > 4000


def test_east_stays_small_across_the_180th_meridian_and_headings_stay_in_a_turn(local, root, probe):
    frames = going()
    for n, values in enumerate(frames):
        values["longitude"] = 179.99999 if n < 100 else -179.99999
        values["heading"] = -1.0 if n < 100 else -359.0
    film(root, probe, frames)
    found = route(local, *ready(local, root))
    (segment,) = found["segments"]
    assert 0 < segment["samples"][-1]["east_m"] < 5
    assert {s["heading_deg"] for s in segment["samples"]} == {359.0, 1.0}


def test_stops_reversing_and_what_was_not_sent(local, root, probe):
    frames = going()
    for values in frames[50:100]:
        del values["speed"]  # a standing car sends no speed: the format leaves out zeros
        del values["gear"]
    for values in frames[100:]:
        values.update(gear=2, speed=-1.5)
    frames[0].update(latitude=0.0, longitude=0.0)  # no position yet
    del frames[1]["latitude"]
    del frames[1]["longitude"]
    del frames[0]["heading"]
    film(root, probe, frames)
    found = route(local, *ready(local, root))
    samples = all_samples(found)
    assert samples[0]["east_m"] is samples[0]["north_m"] is samples[0]["heading_deg"] is None
    placed = next(s for s in samples if s["north_m"] is not None)
    assert 0 <= placed["north_m"] < 1.5 and placed["t_us"] <= 4 * STEP_US
    stopped = next(s for s in samples if s["speed_mps"] is None)
    assert stopped["gear"] is None
    assert 50 * STEP_US <= stopped["t_us"] <= 50 * STEP_US + 100_000
    reverse = next(s for s in samples if s["gear"] == "reverse")
    assert reverse["speed_mps"] == -1.5
    assert 100 * STEP_US <= reverse["t_us"] <= 100 * STEP_US + 100_000


@pytest.mark.parametrize(
    ("speed", "gear", "said"),
    [(-0.0, None, "park"), (10.0, None, None), (None, None, None), (0.0, 7, None)],
)
def test_a_gear_that_was_not_sent_is_park_only_for_a_car_known_to_stand(speed, gear, said):
    sample = Sample(SampleStatus.USABLE, speed_mps=speed, gear=gear)
    assert route_service._out(0, sample, None)["gear"] == said


def test_without_any_position_speed_and_heading_remain(local, root, probe):
    frames = going()
    for values in frames:
        del values["latitude"]
        del values["longitude"]
    film(root, probe, frames)
    found = route(local, *ready(local, root))
    assert found["has_position"] is False
    assert {(s["speed_mps"], s["north_m"]) for s in all_samples(found)} == {(10.0, None)}


def test_a_parked_window_has_no_segments_and_one_gap(local, root, probe):
    film(root, probe, [None] * 200)
    found = route(local, *ready(local, root))
    assert (found["state"], found["segments"], found["has_position"]) == ("ok", [], False)
    assert found["gaps"] == [[0, 5_000_000]]


def test_recordings_that_are_not_connected_are_a_state(local, root, probe):
    film(root, probe, going())
    made = ready(local, root)
    shutil.move(root, root.with_name("unplugged"))
    found = route(local, *made)
    assert (found["state"], found["segments"]) == ("not_connected", [])
    assert "not connected" in found["message"]


def test_a_changed_clip_is_refused_without_its_location(local, root, probe):
    film(root, probe, going())
    made = ready(local, root)
    clip = root / "RecentClips" / f"{FIRST}-front.mp4"
    clip.write_bytes(clip.read_bytes() + b"x")
    refused = ask(local, *made)
    assert refused.status_code == 409
    assert "changed" in refused.json()["detail"]
    assert "TeslaCam" not in refused.text and FIRST not in refused.text
    clip.unlink()
    assert ask(local, *made).status_code == 409


def test_a_folder_that_is_no_longer_allowed_is_refused(local, root, probe, roots):
    film(root, probe, going())
    made = ready(local, root)
    roots[:] = [str(root.parent / "elsewhere")]
    refused = ask(local, *made)
    assert refused.status_code == 409
    assert "media_roots" in refused.json()["detail"]


def test_telemetry_that_cannot_be_read_is_a_state(local, root, probe):
    film(root, probe, going())
    made = ready(local, root)
    probe.replies[f"{FIRST}-front.mp4"] = "fail"
    found = route(local, *made)
    assert (found["state"], found["segments"]) == ("unreadable", [])


def test_a_window_of_another_version_asks_for_a_new_measurement(local, root, probe):
    film(root, probe, going())
    made = ready(local, root)
    change(*made, manifest_version=0)
    assert route(local, *made)["state"] == "measure_again"
    change(*made, manifest_version=1, window_report=b"damaged")
    assert route(local, *made)["state"] == "measure_again"


def test_only_this_sessions_drives_are_answered(local, root, probe, tmp_path):
    film(root, probe, going())
    _, digest = ready(local, root)
    other = tmp_path / "media" / "Other"
    film(other, probe, going(100), SECOND)
    second = create(local, other)
    inspect(local, second)
    assert ask(local, second, digest).status_code == 404
    assert ask(local, 9999, digest).status_code == 404


def test_a_drive_chosen_before_its_clips_changed_is_no_longer_answered(local, root, probe):
    film(root, probe, going())
    session_id, old = ready(local, root)
    film(root, probe, going(first_m=50))
    inspect(local, session_id)
    assert drives(local, session_id)[0]["digest"] != old
    assert ask(local, session_id, old).status_code == 404


def test_the_pin_lock_covers_the_route(local, root, probe, monkeypatch):
    film(root, probe, going())
    made = ready(local, root)
    monkeypatch.setitem(main.pin_lock_config, "enabled", True)
    local.cookies.set("tfm_share_unlock", "anything")  # what a share viewer would carry
    assert ask(local, *made).status_code == 401
