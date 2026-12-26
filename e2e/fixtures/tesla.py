"""The packaged app for the Tesla journey: made-up recordings and a stand-in scene build.

Two things differ from the real app. Requests count as coming from this computer, because
choosing recordings needs that and a published container port cannot give it. Scene builds
need a Mac with msplat, so the computer check and the build itself are stand-ins.
"""

import json
import math
import random
import re
import struct
import subprocess
from pathlib import Path

from server import FixtureTrainer

from backend.__main__ import main
from backend.main import app
from backend.services.splat_backends import ReconstructionCancelled
from backend.services.tesla import scene_job

# The spec creates and removes these files to steer the stand-ins.
NO_MSPLAT = Path("/tmp/no-msplat")
HOLD_BUILD = Path("/tmp/hold-build")

FRAMES, RATE = 360, 36  # ten seconds
SILENT = range(150, 220)  # frames of the first drive without telemetry: a gap in its route
CAMERAS = ("front", "back", "left_repeater", "right_repeater", "left_pillar", "right_pillar")


def ffmpeg(*args, stdin=None):
    command = ["ffmpeg", "-v", "error", "-nostdin" if stdin is None else "-y", *args]
    return subprocess.run(command, input=stdin, capture_output=True, check=True).stdout


def varint(value):
    out = bytearray()
    while value > 0x7F:
        out.append(value & 0x7F | 0x80)
        value >>= 7
    return bytes([*out, value])


def sei(sequence, speed, steering, position):
    """One frame's telemetry, as an H.264 user-data SEI unit holding a protobuf message."""
    # version, gear (drive), counter; then speed and steering as floats
    body = b"\x08\x01\x10\x01\x18" + varint(sequence)
    body += b"\x25" + struct.pack("<f", speed) + b"\x35" + struct.pack("<f", steering)
    if position:  # latitude and longitude as doubles
        body += b"\x59" + struct.pack("<d", position[0])
        body += b"\x61" + struct.pack("<d", position[1])
    payload = b"BBBi" + body
    unit = b"\x05" + bytes([len(payload)]) + payload + b"\x80"
    # Emulation prevention: no two zeros may be followed by a byte below 4.
    return b"\x06" + re.sub(rb"\x00\x00(?=[\x00-\x03])", b"\x00\x00\x03", unit)


def film(stamp, cameras, *, first, located, silent=range(0)):
    """One minute file for each camera, all with the same pictures and telemetry."""
    raw = ffmpeg(
        *("-f", "lavfi", "-i", f"testsrc2=size=320x240:rate={RATE}", "-frames:v", str(FRAMES)),
        *("-c:v", "libx264", "-bf", "0", "-g", str(RATE), "-x264-params", "slices=1"),
        *("-pix_fmt", "yuv420p", "-f", "h264", "pipe:1"),
    )
    noise = random.Random(first)
    speed, steering, north, frame, out = 12.0, 0.0, 0.0, 0, bytearray()
    for unit in filter(None, re.split(rb"\x00{2,}\x01", raw)):
        if unit[0] & 0x1F in (1, 5):  # a picture: its telemetry goes right before it
            speed += noise.uniform(-0.6, 0.6)
            steering += noise.uniform(-4, 4)
            north += abs(speed) / RATE
            # Made up, and nowhere in particular.
            position = (12.0 + north / 111_320, -45.0 + math.sin(north / 20) / 5000)
            if frame not in silent:
                data = sei(first + frame, speed, steering, position if located else None)
                out += b"\x00\x00\x00\x01" + data
            frame += 1
        out += b"\x00\x00\x00\x01" + unit
    assert frame == FRAMES, frame
    folder = Path("media/TeslaCam/RecentClips")
    folder.mkdir(parents=True, exist_ok=True)
    for camera in cameras:
        path = str(folder / f"{stamp}-{camera}.mp4")
        ffmpeg("-framerate", str(RATE), "-f", "h264", "-i", "pipe:0", "-c", "copy", path,
               stdin=bytes(out))  # fmt: skip


def check_computer():
    if NO_MSPLAT.exists():
        raise scene_job.Refused(scene_job.NOT_THIS_COMPUTER)


def build(drive, report, evidence, files, work, *, cancel, progress, take_out_moving_cars):
    """Report a few steps, then write a small scene the real viewer opens."""

    def wait(seconds):
        if cancel.wait(seconds):
            raise ReconstructionCancelled("cancelled")

    progress("reading the clips", 1)
    wait(1)
    progress("following the car", 5)
    while HOLD_BUILD.exists():
        wait(0.2)
    for step, percent in (("preparing the pictures", 25), ("training", 60)):
        progress(step, percent)
        wait(1)
    trained = FixtureTrainer().train(None, work / "scene.ply", None, None, None)
    # The splats lie in z = 0. The front camera looks along +z from a metre in front of them.
    poses = [
        {
            "drive_us": report.start_us + (report.end_us - report.start_us) * i // 2,
            "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            "translation": [0.2 - 0.2 * i, 0, 1],
        }
        for i in range(3)
    ]
    about = {"background": [0.1, 0.2, 0.3], "front_camera": poses}
    (work / "scene.json").write_text(json.dumps(about), encoding="utf-8")
    return scene_job.Built(pictures=24, gaussian_count=trained["gaussian_count"])


class FromThisComputer:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            scope["client"] = ("127.0.0.1", 50000)
        await self.app(scope, receive, send)


def serve():
    film("2026-01-02_03-00-00", CAMERAS, first=1000, located=True, silent=SILENT)
    film("2026-01-02_05-00-00", CAMERAS[:4], first=9000, located=False)
    scene_job.check_computer = check_computer
    scene_job.build = build
    app.add_middleware(FromThisComputer)
    main()
