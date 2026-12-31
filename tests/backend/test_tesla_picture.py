"""One camera's picture at one time of a drive, inside its saved window or anywhere.

Made-up clips. The time-to-frame rules run with a stand-in ffprobe and decoder; the tests
marked as needing FFmpeg decode pictures whose grey level gives their moment.
"""

# ruff: noqa: F811 - the fixtures are imported, then named as arguments

import logging
import shutil
import subprocess
import sys
import threading

import cv2
import numpy as np
import pytest

from backend import main
from backend.services.tesla import picture as picture_service
from tests.backend.test_tesla_sessions import (  # noqa: F401
    create,
    inspect,
    local,
    probe,
    roots,
)
from tests.backend.test_tesla_telemetry import clip_file, message, packet, sei
from tests.backend.test_tesla_window import FIRST, SECOND, base, change, drives, measured, packets

pytestmark = pytest.mark.integration

STEP = 277  # ticks of 1/10000 s between frames
STEP_US = STEP * 100
needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="FFmpeg is not installed"
)


@pytest.fixture
def root(roots, tmp_path):
    return tmp_path / "media" / "TeslaCam"


@pytest.fixture
def decoded(monkeypatch):
    """The decoder answers with the file and frame it was asked for."""
    monkeypatch.setattr(
        picture_service, "_decode", lambda path, clip, native: f"{path.name} {native}".encode()
    )


def film(root, probe, role, contents, ticks, stamp=FIRST):
    path = root / "RecentClips" / f"{stamp}-{role}.mp4"
    probe.replies[path.name] = clip_file(path, contents, ticks)


def plain(root, probe, count=200, role="front", stamp=FIRST, ticks=None):
    ticks = ticks or [n * STEP for n in range(count)]
    film(root, probe, role, [packet()] * len(ticks), ticks, stamp)


def save_window(client, session_id, digest, start_us, end_us):
    seen = client.get(f"{base(session_id)}/drives/{digest}/timing").json()["measurement"]
    body = {"start_us": start_us, "end_us": end_us, "measurement": seen}
    saved = client.patch(f"{base(session_id)}/drives/{digest}/window", json=body)
    assert saved.status_code == 200, saved.text


def ready(client, root, start_us=0, end_us=5_000_000) -> tuple[int, str]:
    session_id = create(client, root)
    inspect(client, session_id)
    digest = drives(client, session_id)[0]["digest"]
    measured(client, session_id, digest)
    save_window(client, session_id, digest, start_us, end_us)
    return session_id, digest


def ask(client, made, t_us, role="front"):
    session_id, digest = made
    url = f"{base(session_id)}/drives/{digest}/picture"
    return client.get(url, params={"role": role, "t_us": t_us})


def shown(client, made, t_us, role="front") -> str:
    response = ask(client, made, t_us, role)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["content-type"] == "image/jpeg"
    return response.content.decode()


FRONT = f"{FIRST}-front.mp4"


def test_the_frame_on_screen_is_answered_at_first_last_and_between(local, root, probe, decoded):
    plain(root, probe)
    made = ready(local, root, 1_000_000, 3_000_000)
    first, last = 1_000_000 // STEP_US + 1, (3_000_000 - 1) // STEP_US
    assert shown(local, made, 1_000_000) == f"{FRONT} {first}"
    assert shown(local, made, first * STEP_US) == f"{FRONT} {first}"
    assert shown(local, made, 50 * STEP_US - 1) == f"{FRONT} 49"
    assert shown(local, made, 50 * STEP_US) == f"{FRONT} 50"
    assert shown(local, made, 3_000_000 - 1) == f"{FRONT} {last}"
    for outside in (999_999, 3_000_000, -1):
        assert ask(local, made, outside).status_code == 422


def test_in_a_hole_there_is_no_picture_from_either_side(local, root, probe, decoded):
    ticks = [n * STEP for n in range(50)] + [n * STEP for n in range(100, 200)]
    plain(root, probe, ticks=ticks)
    made = ready(local, root)
    assert shown(local, made, 49 * STEP_US) == f"{FRONT} 49"
    assert shown(local, made, 50 * STEP_US - 1) == f"{FRONT} 49"
    for t_us in (50 * STEP_US, 75 * STEP_US, 100 * STEP_US - 1):
        refused = ask(local, made, t_us)
        assert refused.status_code == 404, t_us
        assert refused.json()["detail"] == picture_service.IN_HOLE
    assert shown(local, made, 100 * STEP_US) == f"{FRONT} 50"


def test_a_window_that_starts_in_a_hole_says_so(local, root, probe, decoded):
    plain(root, probe, ticks=[0] + [n * STEP for n in range(100, 200)])
    made = ready(local, root, 1_000_000, 5_000_000)
    assert ask(local, made, 1_000_000).status_code == 404
    assert shown(local, made, 100 * STEP_US) == f"{FRONT} 1"


def test_another_camera_is_answered_on_its_own_frame_times(local, root, probe, decoded):
    """The back camera started ten frames later, and has no picture before that."""
    film(root, probe, "front", list(packets(1000, True)), [n * STEP for n in range(200)])
    film(root, probe, "back", list(packets(1000, True))[10:], [n * STEP for n in range(190)])
    made = ready(local, root)
    back = f"{FIRST}-back.mp4"
    assert shown(local, made, 60 * STEP_US + 1000, "back") == f"{back} 50"
    assert shown(local, made, 60 * STEP_US + 1000, "front") == f"{FRONT} 60"
    refused = ask(local, made, 0, "back")
    assert refused.status_code == 404 and refused.json()["detail"] == picture_service.IN_HOLE
    found = local.get(f"{base(made[0])}/drives/{made[1]}/route").json()
    assert found["cameras"] == ["front", "back"]


def test_a_camera_without_a_file_or_not_lined_up_has_no_picture(local, root, probe, decoded):
    plain(root, probe)
    plain(root, probe, role="back")  # no telemetry: it cannot be lined up
    made = ready(local, root)
    missing = ask(local, made, 0, "left_pillar")
    assert (missing.status_code, missing.json()["detail"]) == (404, picture_service.NO_FILE)
    unaligned = ask(local, made, 0, "back")
    assert (unaligned.status_code, unaligned.json()["detail"]) == (404, picture_service.NOT_LINED)
    assert ask(local, made, 0, "roof").status_code == 422


def anywhere(client, made, t_us, role="front"):
    session_id, digest = made
    url = f"{base(session_id)}/drives/{digest}/picture"
    return client.get(url, params={"role": role, "t_us": t_us, "clock": "drive"})


def test_a_drive_shows_its_pictures_before_it_is_measured(local, root, probe, decoded):
    """Each camera counts from the start of its own file, and minutes follow their names."""
    for stamp in (FIRST, SECOND):
        plain(root, probe, stamp=stamp)
        plain(root, probe, count=100, role="back", stamp=stamp)
    session_id = create(local, root)
    inspect(local, session_id)
    (drive,) = drives(local, session_id)
    made = session_id, drive["digest"]

    def seen(t_us, role="front"):
        answer = anywhere(local, made, t_us, role)
        return answer.content.decode() if answer.status_code == 200 else answer.json()["detail"]

    minute = 60_000_000
    assert seen(0) == f"{FRONT} 0"
    assert seen(50 * STEP_US, "back") == f"{FIRST}-back.mp4 50"
    assert seen(minute + 50 * STEP_US) == f"{SECOND}-front.mp4 50"
    assert seen(150 * STEP_US, "back") == picture_service.IN_HOLE  # its file is over
    assert seen(200 * STEP_US) == picture_service.NO_FILE_NOW  # between the two minutes
    assert seen(0, "left_pillar") == picture_service.NO_FILE_NOW
    for outside in (-1, minute + 200 * STEP_US):
        refused = anywhere(local, made, outside)
        assert (refused.status_code, refused.json()["detail"]) == (
            422,
            "That time is not in this drive.",
        )


def test_a_measured_drive_shows_its_pictures_on_the_measured_clock(local, root, probe, decoded):
    """Ten frames later is where the back camera began. The pillar cannot be lined up."""
    film(root, probe, "front", list(packets(1000, True)), [n * STEP for n in range(200)])
    film(root, probe, "back", list(packets(1000, True))[10:], [n * STEP for n in range(190)])
    plain(root, probe, role="left_pillar")
    made = ready(local, root, 0, 1_000_000)
    late = 60 * STEP_US + 1000  # after the saved window
    assert ask(local, made, late).status_code == 422
    assert anywhere(local, made, late).content.decode() == f"{FRONT} 60"
    assert anywhere(local, made, late, "back").content.decode() == f"{FIRST}-back.mp4 50"
    assert anywhere(local, made, 0, "back").json()["detail"] == picture_service.IN_HOLE
    pillar = anywhere(local, made, late, "left_pillar")
    assert pillar.content.decode() == f"{FIRST}-left_pillar.mp4 60"
    assert ask(local, made, 0, "left_pillar").json()["detail"] == picture_service.NOT_LINED


def test_a_frame_the_file_lost_is_not_replaced_by_another(local, root, probe, decoded):
    plain(root, probe, ticks=[n * STEP for n in range(200) if not 50 <= n < 100])
    session_id = create(local, root)
    inspect(local, session_id)
    made = session_id, drives(local, session_id)[0]["digest"]
    assert anywhere(local, made, 49 * STEP_US).content.decode() == f"{FRONT} 49"
    assert anywhere(local, made, 75 * STEP_US).json()["detail"] == picture_service.IN_HOLE
    assert anywhere(local, made, 100 * STEP_US).content.decode() == f"{FRONT} 50"


def test_refusals_are_like_the_routes_and_hold_nothing_private(
    local, root, probe, decoded, roots, tmp_path, caplog
):
    plain(root, probe)
    session_id = create(local, root)
    inspect(local, session_id)
    digest = drives(local, session_id)[0]["digest"]
    made = session_id, digest
    unsaved = ask(local, made, 0)
    assert unsaved.status_code == 409 and "window" in unsaved.json()["detail"]

    measured(local, session_id, digest)
    save_window(local, session_id, digest, 0, 5_000_000)
    clip = root / "RecentClips" / FRONT
    said = [unsaved]
    with caplog.at_level(logging.DEBUG, logger="backend"):
        original = clip.read_bytes()
        clip.write_bytes(original + b"x")
        said.append(ask(local, made, 0))
        assert "changed" in said[-1].json()["detail"]
        clip.unlink()
        said.append(ask(local, made, 0))
        clip.write_bytes(original)
        shutil.move(root, root.with_name("unplugged"))
        said.append(ask(local, made, 0))
        assert "not connected" in said[-1].json()["detail"]
        shutil.move(root.with_name("unplugged"), root)
        roots[:] = [str(root.parent / "elsewhere")]
        said.append(ask(local, made, 0))
        assert "media_roots" in said[-1].json()["detail"]
        roots[:] = [str(tmp_path / "media")]
        change(session_id, digest, manifest_version=0)
        said.append(ask(local, made, 0))
        assert "Measure" in said[-1].json()["detail"]
    assert [r.status_code for r in said] == [409] * 6
    for text in [r.text for r in said] + [caplog.text]:
        assert str(tmp_path) not in text and FIRST not in text


def test_a_clip_that_changes_while_it_is_decoded_is_not_answered(local, root, probe, monkeypatch):
    plain(root, probe)
    made = ready(local, root)

    def rewrite(path, clip, native):
        path.write_bytes(path.read_bytes())
        path.write_bytes(path.read_bytes() + b"x")
        return b"picture"

    monkeypatch.setattr(picture_service, "_decode", rewrite)
    refused = ask(local, made, 0)
    assert refused.status_code == 409 and "changed" in refused.json()["detail"]


def test_only_this_sessions_drives_and_never_past_the_pin_lock(
    local, root, probe, decoded, tmp_path, monkeypatch
):
    plain(root, probe)
    made = ready(local, root)
    other = tmp_path / "media" / "Other"
    plain(other, probe, count=100, stamp=SECOND)
    second = create(local, other)
    inspect(local, second)
    assert ask(local, (second, made[1]), 0).status_code == 404
    assert ask(local, (9999, made[1]), 0).status_code == 404
    monkeypatch.setitem(main.pin_lock_config, "enabled", True)
    local.cookies.set("tfm_share_unlock", "anything")  # what a share viewer would carry
    assert ask(local, made, 0).status_code == 401


def test_at_most_two_decoders_run_and_a_third_is_told_to_come_back(local, root, probe, monkeypatch):
    plain(root, probe)
    made = ready(local, root)
    running, finish = threading.Semaphore(0), threading.Event()

    def slow(argv, **_):
        running.release()
        assert finish.wait(10)
        return subprocess.CompletedProcess(argv, 0, b"picture")

    monkeypatch.setattr(picture_service.subprocess, "run", slow)
    monkeypatch.setattr(picture_service, "WAIT_S", 0.05)
    threads = [threading.Thread(target=picture_service._run, args=(["ffmpeg"],)) for _ in range(2)]
    for thread in threads:
        thread.start()
    assert running.acquire(timeout=5) and running.acquire(timeout=5)
    monkeypatch.setattr(picture_service.shutil, "which", lambda _: "ffmpeg")
    busy = ask(local, made, 0)
    assert (busy.status_code, busy.json()["detail"]) == (503, picture_service.BUSY)
    finish.set()
    for thread in threads:
        thread.join()
    assert ask(local, made, 0).status_code == 200


def test_a_decoder_that_takes_too_long_is_killed(monkeypatch):
    started = []
    popen = subprocess.Popen

    def spy(*args, **kwargs):
        started.append(popen(*args, **kwargs))
        return started[-1]

    monkeypatch.setattr(picture_service.subprocess, "Popen", spy)
    monkeypatch.setattr(picture_service, "TIMEOUT_S", 0.2)
    with pytest.raises(picture_service.Refused):
        picture_service._run([sys.executable, "-c", "import time; time.sleep(30)"])
    assert started[0].poll() is not None
    assert picture_service._slots.acquire(blocking=False)  # both places are free again
    assert picture_service._slots.acquire(blocking=False)
    picture_service._slots.release()
    picture_service._slots.release()


# ---- real pictures ----


def real_clip(path, moments, *, size="320x240", telemetry=None, rotate=None):
    """A clip whose frame for moment n has the luma 16 + 4 (n mod 50).

    ``telemetry`` is one protobuf message per moment, put into the stream before each frame.
    """
    path.parent.mkdir(parents=True, exist_ok=True)

    def ffmpeg(*args):
        subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=60)

    stream = path.with_suffix(".h264")
    luma = f"geq=lum='16+4*mod(N+{moments[0]},50)':cb=128:cr=128"
    ffmpeg(
        *("-f", "lavfi", "-i", f"nullsrc=s={size}:r=30,format=yuv420p,{luma}"),
        *("-frames:v", str(len(moments)), "-c:v", "libx264", "-preset", "ultrafast"),
        *("-g", "30", "-bf", "0", "-x264-params", "aud=1", str(stream)),
    )
    if telemetry:
        mark = b"\x00\x00\x00\x01\x09"
        head, *units = stream.read_bytes().split(mark)
        stream.write_bytes(
            head
            + b"".join(
                mark + unit[:1] + b"\x00\x00\x00\x01" + sei(proto) + unit[1:]
                for unit, proto in zip(units, telemetry, strict=True)
            )
        )
    turn = ("-display_rotation", str(rotate)) if rotate else ()
    ffmpeg("-r", "30", *turn, "-i", str(stream), "-c", "copy", str(path))
    stream.unlink()


def moment_of(jpeg: bytes) -> int:
    grey = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
    return round(float(grey.mean()) * 219 / 255 / 4)


def size_of(jpeg: bytes) -> tuple[int, int]:
    height, width = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE).shape
    return width, height


def counted(moments) -> list[bytes]:
    """Telemetry that lets two cameras be lined up: a counter and values that keep changing."""
    noise = np.random.default_rng(7)
    speeds = 12 + np.cumsum(noise.uniform(-0.6, 0.6, 300))
    steering = np.cumsum(noise.uniform(-4, 4, 300))
    return [
        message(sequence=1000 + n, speed=float(speeds[n]), steering=float(steering[n]))
        for n in moments
    ]


@needs_ffmpeg
def test_real_pictures_of_two_cameras_show_the_right_moment(local, root):
    front, back = range(150), range(15, 150)
    for role, moments in (("front", front), ("back", back)):
        path = root / "RecentClips" / f"{FIRST}-{role}.mp4"
        real_clip(path, moments, telemetry=counted(moments))
    made = ready(local, root, 0, 4_000_000)

    def seen(t_us, role="front"):
        response = ask(local, made, t_us, role)
        assert response.status_code == 200, response.text
        return moment_of(response.content)

    # Frame n of the drive is on screen from n/30 s. Keyframes are every 30 frames.
    for n in (0, 1, 29, 30, 31, 47, 119):
        assert seen(n * 1_000_000 // 30 + 5_000) == n % 50, n
    assert seen(4_000_000 - 1) == 119 % 50
    assert seen(47 * 1_000_000 // 30 + 5_000, "back") == 47
    assert ask(local, made, 0, "back").status_code == 404


@needs_ffmpeg
@pytest.mark.parametrize(
    ("size", "rotate", "expected"),
    [("1280x960", None, (960, 720)), ("322x242", 90, (242, 322)), ("2x2", None, (2, 2))],
)
def test_a_real_picture_is_upright_and_at_most_960_wide(local, root, size, rotate, expected):
    path = root / "RecentClips" / FRONT
    real_clip(path, range(40), size=size, rotate=rotate)
    made = ready(local, root, 0, 1_000_000)
    response = ask(local, made, 500_000)
    assert response.status_code == 200, response.text
    assert size_of(response.content) == expected


@needs_ffmpeg
def test_a_clip_ffmpeg_cannot_decode_is_refused_in_plain_words(local, root, monkeypatch):
    real_clip(root / "RecentClips" / FRONT, range(40))
    made = ready(local, root, 0, 1_000_000)
    monkeypatch.setattr(picture_service.shutil, "which", lambda _: "/usr/bin/false")
    refused = ask(local, made, 0)
    assert (refused.status_code, refused.json()["detail"]) == (409, picture_service.UNREADABLE)
    monkeypatch.setattr(picture_service.shutil, "which", lambda _: None)
    assert "ffmpeg" in ask(local, made, 0).json()["detail"]
