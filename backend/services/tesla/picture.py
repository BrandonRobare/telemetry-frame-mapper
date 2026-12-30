"""One camera's picture at one time of a drive, decoded on request.

Nothing is kept: no file and no cache. No message holds a location, a time or a place.
"""

from __future__ import annotations

import shutil
import subprocess
import threading
from bisect import bisect_right
from pathlib import Path

from backend.db.models import TeslaDrive
from backend.services.tesla import inventory, measure, route, store, sync

MAX_WIDTH = 960
TIMEOUT_S = 5.0  # also the longest a decoder outlives a client that has gone
WAIT_S = 2.0
_slots = threading.BoundedSemaphore(2)  # decoders at once, over the whole process

NO_FILE = "This camera has no file in the saved window."
NOT_LINED = "This camera is not lined up with the others, so its picture cannot be placed in time."
NO_FILE_NOW = "This camera has no file at this time."
IN_HOLE = "This camera has no picture at this time."
UNREADABLE = "This picture could not be read from the recording."
NO_FFMPEG = "ffmpeg is not installed, so pictures cannot be shown."
BUSY = "Other pictures are still being read. Try again shortly."


class Refused(ValueError):
    """The picture cannot be read now."""


class NoPicture(ValueError):
    """The camera has nothing to show at this time."""


class Outside(ValueError):
    """The time is not in the saved window, or not in the drive."""


class Busy(RuntimeError):
    pass


def read(selection: store.Selection, drive, row: TeslaDrive | None, role: str, t_us: int) -> bytes:
    """The JPEG of the frame of ``role`` on screen at ``t_us``, drive-relative.

    Raises the errors above, ``measure.Unreadable``, ``store.MediaError`` and
    ``inventory.CaptureError``.
    """
    if row is None or row.window_report is None:
        raise Refused(route.NO_WINDOW)
    start_us, end_us, frames = measure.read_window_frames(row, role)
    if not start_us <= t_us < end_us:
        raise Outside("That time is not in the saved window.")
    window = measure.read_window(row)
    if window is None:
        raise measure.Unreadable(measure.MEASURE_AGAIN)
    holes = {camera["role"]: camera["holes"] for camera in window["holes"]}
    if role not in holes:
        raise NoPicture(NO_FILE)
    if not frames:
        raise NoPicture(NOT_LINED if holes[role] is None else IN_HOLE)
    clips = {c.clip_id: c for group in drive.groups for c in group.clips}
    return _confirmed(selection, *_shown(frames, clips, t_us, end_us))


def read_drive(
    selection: store.Selection, drive, row: TeslaDrive | None, role: str, t_us: int
) -> bytes:
    """As ``read``, for any time of the inspected drive, whether or not it is measured.

    The caller has to say which cameras are lined up: the others count their time from the start
    of their own file, and so do all of them before the first measurement.
    """
    stored = measure.read_measurement(row)
    try:
        known = sync.Alignments.from_json(stored["alignments"]) if stored else None
        clip, native = sync.frame_at(drive, known, role, t_us)
    except sync.WindowError:
        raise Outside("That time is not in this drive.") from None
    except sync.NoFrame as exc:
        raise NoPicture(NO_FILE_NOW if exc.no_file else IN_HOLE) from None
    except measure._DAMAGED:
        raise measure.Unreadable(measure.MEASURE_AGAIN) from None
    return _confirmed(selection, clip, native)


def _confirmed(selection: store.Selection, clip: inventory.Clip, native: int) -> bytes:
    store.confirm(selection)
    try:
        return _picture(selection, clip, native)
    except (OSError, inventory._Rejected):
        store.confirm(selection)  # a drive pulled part way through is the better explanation
        raise Refused(route._CHANGED) from None
    except (Refused, inventory.CaptureError):
        store.confirm(selection)
        raise


def _shown(frames, clips, t_us: int, end_us: int) -> tuple[inventory.Clip, int]:
    """The frame on screen at ``t_us``; a hole is what the saved window calls one."""
    times = [time_us for _, _, time_us in frames]
    at = bisect_right(times, t_us) - 1
    clip_id, native, _ = frames[max(at, 0)]
    clip = clips[clip_id]
    step = sync._step(sync._local_times(clip))
    if at < 0:
        # The frame on screen is the one before the window, so the first one stands for it
        # only when it follows within a frame.
        gone = times[0] - t_us >= step
    else:
        after = times[at + 1] if at + 1 < len(times) else end_us
        gone = after - times[at] > sync.HOLE_FACTOR * step and t_us >= times[at] + step
    if gone:
        raise NoPicture(IN_HOLE)
    return clip, native


def _picture(selection: store.Selection, clip: inventory.Clip, native: int) -> bytes:
    """Decode from the inspected file.

    Hashing the whole file for every picture is too slow, so only its size is compared with
    the inspection's, and that it stays the same file while it is read. A rewrite in place
    to exactly the same size before this request is not noticed.
    """
    path = inventory.resolve_files(selection.root or list(selection.files)).get(clip.clip_id)
    if path is None:
        raise Refused(route._CHANGED)
    stream, info = inventory._open(path, path.parent)
    with stream:
        if info.st_size != clip.size_bytes:
            raise Refused(route._CHANGED)
        found = _decode(path, clip, native)
        if not inventory._unchanged(stream, path, info):
            raise Refused(route._CHANGED)
    return found


def _decode(path: Path, clip: inventory.Clip, native: int) -> bytes:
    """Seek to the keyframe before the frame, then take the first frame from its time on."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise Refused(NO_FFMPEG)
    video = clip.video
    ticks, base = video.timestamps(), video.time_base
    key = (ticks[sync._keyframe(clip, native)] + 0.5) * base
    wanted = (ticks[native] - 0.5) * base
    return _run(
        [
            ffmpeg,
            *("-v", "error", "-nostdin"),
            # The times are the file's own, as the inspection recorded them.
            *("-seek_timestamp", "1", "-ss", f"{float(key):.9f}", "-noaccurate_seek", "-copyts"),
            *inventory._input_argv(path),
            *("-map", f"0:{video.index}", "-an"),
            "-vf",
            f"select='gte(t,{float(wanted):.9f})',scale='trunc(min({MAX_WIDTH},iw)/2)*2':-2",
            *("-frames:v", "1", "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"),
        ]
    )


def _run(argv: list[str]) -> bytes:
    """The decoder's output, held in memory. It is killed when it takes too long."""
    if not _slots.acquire(timeout=WAIT_S):
        raise Busy(BUSY)
    try:
        done = subprocess.run(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise Refused(UNREADABLE) from None
    finally:
        _slots.release()
    if done.returncode or not done.stdout:
        raise Refused(UNREADABLE)
    return done.stdout
