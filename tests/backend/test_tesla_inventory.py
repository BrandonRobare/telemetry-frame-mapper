"""Synthetic TeslaCam folders and a stand-in ffprobe. No real footage and no real processes,
except the last test, which runs only where FFmpeg is installed."""

import hashlib
import json
import os
import shutil
import struct
import subprocess
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path

import pytest

from backend.services.tesla import inventory
from backend.services.tesla.inventory import ClipState, inspect_capture, resolve_files

pytestmark = pytest.mark.integration

FOUR = ("front", "back", "left_repeater", "right_repeater")
SIX = (*FOUR, "left_pillar", "right_pillar")
STAMP = "2026-01-02_03-04-05"
EVENT = "2026-01-02_03-05-00"
LATER = "2026-01-02_04-00-00"


def box(kind: bytes, body: bytes = b"") -> bytes:
    return struct.pack(">I4s", 8 + len(body), kind) + body


MP4 = box(b"ftyp", b"mp42" + bytes(4)) + box(b"mdat", bytes(32)) + box(b"moov", bytes(8))


def probe_json(codec="h264", width=1280, height=960, pts=(0, 1001, 2002), **extra):
    stream = {
        "index": 0,
        "id": "0x1",
        "codec_type": "video",
        "codec_name": codec,
        "width": width,
        "height": height,
        "time_base": "1/36000",
        "duration_ts": 3003,
        **extra,
    }
    packets = [{"stream_index": 0, "pts": value} for value in pts]
    return {"packets": packets, "streams": [stream]}


@dataclass
class Run:
    argv: list
    process: "FakeProcess"


class FakeProcess:
    def __init__(self, stdout, output: bytes, code: int, hang: bool):
        stdout.write(output)
        stdout.flush()
        self.code, self.hang = code, hang
        self.returncode, self.killed, self.waited = None, False, False

    def poll(self):
        if not self.hang and not self.killed:
            self.returncode = self.code
        return self.returncode

    def kill(self):
        self.killed, self.returncode = True, -9

    def wait(self, timeout=None):
        self.waited = True
        return self.returncode


class FakeProbe:
    """Answers by file name. A reply is a dict, raw bytes, "hang" or "fail"."""

    def __init__(self):
        self.replies, self.runs, self.on_start = {}, [], None

    def __call__(self, argv, *, stdout, **kwargs):
        assert not kwargs.get("shell")
        name = Path(argv[-1]).name
        if self.on_start:
            self.on_start(argv[-1].removeprefix("file:"))
        reply = self.replies.get(name, probe_json())
        output = reply if isinstance(reply, bytes) else b""
        if isinstance(reply, dict):
            output = json.dumps(reply).encode()
        process = FakeProcess(stdout, output, int(reply == "fail"), reply == "hang")
        self.runs.append(Run(argv, process))
        return process


@pytest.fixture
def probe(monkeypatch):
    fake = FakeProbe()
    monkeypatch.setattr(inventory.shutil, "which", lambda _: "/usr/bin/ffprobe")
    monkeypatch.setattr(inventory.subprocess, "Popen", fake)
    return fake


def clips(folder: Path, stamp=STAMP, roles=FOUR, data=MP4) -> list[Path]:
    folder.mkdir(parents=True, exist_ok=True)
    paths = [folder / f"{stamp}-{role}.mp4" for role in roles]
    for path in paths:
        path.write_bytes(data)
    return paths


def drive(tmp_path: Path) -> Path:
    return tmp_path / "TeslaCam"


def all_clips(manifest):
    return [clip for group in manifest.groups for clip in group.clips]


def only_clip(manifest):
    (clip,) = all_clips(manifest)
    return clip


def reasons(manifest):
    return sorted((entry.name, entry.reason) for entry in manifest.quarantine)


def snapshot(root: Path):
    return sorted(
        (path.as_posix(), path.lstat().st_mtime_ns, path.is_file() and path.read_bytes())
        for path in root.rglob("*")
    )


def test_four_and_six_camera_groups_in_any_order(tmp_path, probe):
    root = drive(tmp_path)
    four = clips(root / "RecentClips", roles=FOUR)
    manifest = inspect_capture(list(reversed(four)))
    (group,) = manifest.groups
    assert [clip.role for clip in group.clips] == list(FOUR)
    assert group.missing_roles == () and not group.partial
    assert (group.folder, group.event) == ("RecentClips", "")
    assert (group.timestamp_text, group.local_time) == (STAMP, "2026-01-02T03:04:05")

    six = clips(root / "SentryClips" / EVENT, stamp=LATER, roles=SIX)
    manifest = inspect_capture(six + four)
    recent, sentry = manifest.groups
    assert [clip.role for clip in sentry.clips] == list(SIX)
    # One drive with pillar cameras: the earlier group is now short of them.
    assert recent.missing_roles == ("left_pillar", "right_pillar")
    assert manifest == inspect_capture(four + six) == inspect_capture(root)
    assert manifest.digest == inspect_capture(root).digest


def test_partial_group_names_missing_roles(tmp_path, probe):
    clips(drive(tmp_path) / "RecentClips", roles=("front", "back"))
    (group,) = inspect_capture(drive(tmp_path)).groups
    assert group.partial and group.missing_roles == ("left_repeater", "right_repeater")


def test_same_basenames_stay_in_their_events(tmp_path, probe):
    clips(drive(tmp_path) / "SavedClips" / EVENT)
    clips(drive(tmp_path) / "SavedClips" / LATER)
    manifest = inspect_capture(drive(tmp_path))
    assert [group.event for group in manifest.groups] == [EVENT, LATER]
    assert len({clip.clip_id for clip in all_clips(manifest)}) == 8
    assert not manifest.quarantine


def test_recent_clips_day_folders_and_rear_spelling(tmp_path, probe):
    folder = drive(tmp_path) / "RecentClips" / STAMP[:10]
    clips(folder, roles=("front", "rear"))
    (group,) = inspect_capture(drive(tmp_path)).groups
    assert [clip.role for clip in group.clips] == ["front", "back"]


def test_duplicate_unknown_and_unreadable_names_are_quarantined(tmp_path, probe):
    folder = drive(tmp_path) / "RecentClips"
    clips(folder, roles=("front", "back", "rear", "roof"))
    clips(folder, stamp="2026-13-40_99-00-00", roles=("front",))
    (folder / "holiday.mp4").write_bytes(MP4)
    (folder / "-v.mp4").write_bytes(MP4)
    manifest = inspect_capture(drive(tmp_path))
    assert [clip.role for clip in all_clips(manifest)] == ["front"]
    assert reasons(manifest) == [
        ("-v.mp4", "unrecognised_name"),
        (f"{STAMP}-back.mp4", "duplicate_role"),
        (f"{STAMP}-rear.mp4", "duplicate_role"),
        (f"{STAMP}-roof.mp4", "unknown_role"),
        ("2026-13-40_99-00-00-front.mp4", "ambiguous_timestamp"),
        ("holiday.mp4", "unrecognised_name"),
    ]
    assert all(entry.message.endswith(".") for entry in manifest.quarantine)


def test_two_drives_are_quarantined_for_review(tmp_path, probe):
    clips(tmp_path / "one" / "TeslaCam" / "RecentClips", roles=("front",))
    clips(tmp_path / "two" / "TeslaCam" / "RecentClips", roles=("front",))
    manifest = inspect_capture(tmp_path)
    assert manifest.groups == ()
    assert [entry.reason for entry in manifest.quarantine] == ["mixed_drives"] * 2
    assert len({entry.clip_id for entry in manifest.quarantine}) == 2


def test_media_facts_rotation_resolution_and_variable_frame_rate(tmp_path, probe):
    front, back = clips(drive(tmp_path) / "RecentClips", roles=("front", "back"))
    probe.replies[front.name] = probe_json(width=2896, height=1876, pts=(3000, -10, 0, 900))
    probe.replies[back.name] = probe_json(
        codec="hevc", side_data_list=[{"rotation": -90}], duration_ts=None
    )
    first, second = all_clips(inspect_capture(drive(tmp_path)))
    assert first.state is ClipState.USABLE
    assert (first.video.width, first.video.height) == (2896, 1876)
    assert first.video.time_base == Fraction(1, 36000)
    # Packet order is decode order. Presentation order is stored, gaps and all.
    assert list(first.video.timestamps()) == [-10, 0, 900, 3000]
    assert (first.video.index, first.video.track_id, first.video.duration_ts) == (0, "0x1", 3003)
    assert (second.video.codec, second.video.rotation) == ("hevc", 270)
    assert second.video.duration_ts is None
    assert first.sha256 == hashlib.sha256(MP4).hexdigest() and first.size_bytes == len(MP4)


def test_probe_arguments_are_fixed_and_restrict_what_ffprobe_opens(tmp_path, probe):
    (path,) = clips(drive(tmp_path) / "RecentClips", roles=("front",))
    inspect_capture([path])
    argv = probe.runs[0].argv
    for option, value in (
        ("-protocol_whitelist", "file"),
        ("-format_whitelist", "mov"),
        ("-f", "mov"),
        ("-enable_drefs", "0"),
        ("-use_absolute_path", "0"),
    ):
        assert argv[argv.index(option) + 1] == value
    assert argv[-2:] == ["-i", f"file:{path}"]
    assert probe.runs[0].process.waited


@pytest.mark.parametrize(
    ("data", "state"),
    [
        (b"", ClipState.PARTIAL_COPY),
        (MP4[:-4], ClipState.PARTIAL_COPY),
        (MP4[: MP4.index(b"moov") - 4], ClipState.PARTIAL_COPY),
        (b"#EXTM3U\nhttp://example.invalid/x.ts\n", ClipState.CORRUPT),
        (b"ffconcat version 1.0\nfile other.mp4\n", ClipState.CORRUPT),
        (bytes(64), ClipState.CORRUPT),
        (box(b"ftyp") + struct.pack(">I4s", 3, b"moov"), ClipState.CORRUPT),
    ],
)
def test_broken_containers_never_reach_ffprobe(tmp_path, probe, data, state):
    clips(drive(tmp_path) / "RecentClips", roles=("front",), data=data)
    assert only_clip(inspect_capture(drive(tmp_path))).state is state
    assert probe.runs == []


@pytest.mark.parametrize(
    ("reply", "state"),
    [
        ("fail", ClipState.CORRUPT),
        (b"not json", ClipState.CORRUPT),
        (b"[]", ClipState.CORRUPT),
        (b'{"streams": [1]}', ClipState.CORRUPT),
        (probe_json(time_base="0/0"), ClipState.CORRUPT),
        (probe_json(time_base="1/0"), ClipState.CORRUPT),
        (probe_json(time_base="1/1"), ClipState.CORRUPT),
        (probe_json(width=0), ClipState.CORRUPT),
        (probe_json(pts=()), ClipState.CORRUPT),
        (probe_json(pts=(0, 0)), ClipState.CORRUPT),
        (probe_json(pts=(0, "N/A")), ClipState.CORRUPT),
        (probe_json(pts=(0, 2**70)), ClipState.CORRUPT),
        (probe_json(codec="mpeg4"), ClipState.UNSUPPORTED),
        ({"streams": [], "packets": []}, ClipState.UNSUPPORTED),
        ({"streams": probe_json()["streams"] * 2}, ClipState.UNSUPPORTED),
        ({"streams": [{"codec_type": "data"}] * 100_000}, ClipState.TOO_LARGE),
        (probe_json(pts=range(inventory.MAX_PACKETS + 1)), ClipState.TOO_LARGE),
        (b" " * (inventory.MAX_OUTPUT_BYTES + 1), ClipState.TOO_LARGE),
    ],
)
def test_bad_probe_results_are_told_apart(tmp_path, probe, reply, state):
    front, back = clips(drive(tmp_path) / "RecentClips", roles=("front", "back"))
    probe.replies[front.name] = reply
    bad, good = all_clips(inspect_capture(drive(tmp_path)))
    assert (bad.state, bad.video, good.state) == (state, None, ClipState.USABLE)


def test_timeout_kills_and_reaps(tmp_path, probe, monkeypatch):
    monkeypatch.setattr(inventory, "PROBE_TIMEOUT_S", 0.05)
    front, _ = clips(drive(tmp_path) / "RecentClips", roles=("front", "back"))
    probe.replies[front.name] = "hang"
    bad, good = all_clips(inspect_capture(drive(tmp_path)))
    assert (bad.state, good.state) == (ClipState.TIMED_OUT, ClipState.USABLE)
    (hung,) = [run.process for run in probe.runs if run.process.hang]
    assert hung.killed and hung.waited


def test_output_flood_kills_a_running_probe(tmp_path, probe, monkeypatch):
    monkeypatch.setattr(inventory, "MAX_OUTPUT_BYTES", 10)
    (path,) = clips(drive(tmp_path) / "RecentClips", roles=("front",))

    def flood(argv, *, stdout, **_):
        probe.runs.append(Run(argv, FakeProcess(stdout, bytes(100), 0, hang=True)))
        return probe.runs[-1].process

    monkeypatch.setattr(inventory.subprocess, "Popen", flood)
    assert only_clip(inspect_capture([path])).state is ClipState.TOO_LARGE
    assert probe.runs[0].process.killed and probe.runs[0].process.waited


def test_cancel_during_a_probe_leaves_no_process(tmp_path, probe):
    for path in clips(drive(tmp_path) / "RecentClips", roles=("front", "back")):
        probe.replies[path.name] = "hang"
    with pytest.raises(inventory.InspectionCancelled):
        inspect_capture(drive(tmp_path), cancel=lambda: bool(probe.runs))
    assert len(probe.runs) == 1
    assert probe.runs[0].process.killed and probe.runs[0].process.waited


def test_cancel_before_any_probe(tmp_path, probe):
    clips(drive(tmp_path) / "RecentClips")
    with pytest.raises(inventory.InspectionCancelled):
        inspect_capture(drive(tmp_path), cancel=lambda: True)
    assert probe.runs == []


def test_limits(tmp_path, probe, monkeypatch):
    clips(drive(tmp_path) / "RecentClips")
    monkeypatch.setattr(inventory, "MAX_FILE_BYTES", len(MP4) - 1)
    manifest = inspect_capture(drive(tmp_path))
    assert {(c.state, c.sha256) for c in all_clips(manifest)} == {(ClipState.TOO_LARGE, None)}
    monkeypatch.setattr(inventory, "MAX_CLIPS", 3)
    with pytest.raises(inventory.TooManyClips):
        inspect_capture(drive(tmp_path))
    monkeypatch.setattr(inventory, "MAX_CLIPS", 100)
    monkeypatch.setattr(inventory, "MAX_ENTRIES", 3)
    with pytest.raises(inventory.TooManyClips):
        inspect_capture(drive(tmp_path))
    assert probe.runs == []


def test_missing_ffprobe_still_groups(tmp_path, monkeypatch):
    monkeypatch.setattr(inventory.shutil, "which", lambda _: None)
    clips(drive(tmp_path) / "RecentClips", data=b"")
    (group,) = inspect_capture(drive(tmp_path)).groups
    assert {clip.state for clip in group.clips} == {ClipState.NOT_PROBED}
    assert len(group.clips) == 4 and all(clip.sha256 for clip in group.clips)


def test_ffprobe_that_cannot_start(tmp_path, probe, monkeypatch):
    def refuse(*_, **__):
        raise PermissionError("/private/ffprobe")

    monkeypatch.setattr(inventory.subprocess, "Popen", refuse)
    clips(drive(tmp_path) / "RecentClips", roles=("front",))
    assert only_clip(inspect_capture(drive(tmp_path))).state is ClipState.NOT_PROBED


def test_encrypted_folder_is_never_opened(tmp_path, probe, monkeypatch):
    clips(drive(tmp_path) / "EncryptedClips", roles=("front",), data=b"opaque")
    (drive(tmp_path) / "EncryptedClips" / "other.bin").write_bytes(b"opaque")
    monkeypatch.setattr(inventory.os, "open", lambda *_: pytest.fail("opened"))
    manifest = inspect_capture(drive(tmp_path))
    clip = only_clip(manifest)
    assert (clip.state, clip.sha256) == (ClipState.ENCRYPTED, None)
    assert manifest.encrypted_folder and probe.runs == []
    assert "dashcam.tesla.com," in clip.message.split() and "key" not in clip.message.lower()


def test_an_encrypted_folder_with_other_names_is_still_reported(tmp_path, probe):
    folder = drive(tmp_path) / "EncryptedClips"
    folder.mkdir(parents=True)
    (folder / "blob").write_bytes(b"opaque")
    assert inspect_capture(drive(tmp_path)).encrypted_folder


def test_symlinks_are_refused(tmp_path, probe):
    outside = clips(tmp_path / "outside", roles=("front",))[0]
    folder = drive(tmp_path) / "RecentClips"
    folder.mkdir(parents=True)
    (folder / outside.name).symlink_to(outside)
    (drive(tmp_path) / "SavedClips").symlink_to(tmp_path / "outside", target_is_directory=True)
    for selection in (drive(tmp_path), [folder / outside.name]):
        manifest = inspect_capture(selection)
        assert manifest.groups == ()
        assert {entry.reason for entry in manifest.quarantine} == {"linked"}
    assert probe.runs == [] and resolve_files(drive(tmp_path)) == {}
    link = tmp_path / "link"
    link.symlink_to(drive(tmp_path), target_is_directory=True)
    with pytest.raises(inventory.CaptureError):
        inspect_capture(link)


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs FIFOs")
def test_fifos_and_directories_named_like_clips(tmp_path, probe):
    folder = drive(tmp_path) / "RecentClips"
    folder.mkdir(parents=True)
    os.mkfifo(folder / f"{STAMP}-front.mp4")
    (folder / f"{STAMP}-back.mp4").mkdir()
    for selection in (drive(tmp_path), sorted(folder.iterdir())):
        manifest = inspect_capture(selection)
        assert manifest.groups == ()
        assert [entry.reason for entry in manifest.quarantine] == ["not_a_file"] * 2
    assert probe.runs == []


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs FIFOs")
def test_a_clip_swapped_for_a_fifo_does_not_hang(tmp_path, probe, monkeypatch):
    (path,) = clips(drive(tmp_path) / "RecentClips", roles=("front",))
    real_open = os.open

    def swap(target, *args):
        if Path(target).name == path.name:
            path.unlink()
            os.mkfifo(path)
        return real_open(target, *args)

    monkeypatch.setattr(inventory.os, "open", swap)
    assert only_clip(inspect_capture([path])).state is ClipState.CHANGED


@pytest.mark.parametrize("when", ["hashing", "probing"])
def test_file_changed_while_read(tmp_path, probe, monkeypatch, when):
    (path,) = clips(drive(tmp_path) / "RecentClips", roles=("front",))
    grow = lambda: path.open("ab").write(b"more")  # noqa: E731
    if when == "probing":
        probe.on_start = lambda _: grow()
    else:
        sha256 = hashlib.sha256

        def changing(*args):
            if not args:
                grow()
            return sha256(*args)

        monkeypatch.setattr(inventory.hashlib, "sha256", changing)
    clip = only_clip(inspect_capture([path]))
    assert (clip.state, clip.sha256, clip.video) == (ClipState.CHANGED, None, None)


def test_unreadable_clip_does_not_stop_the_rest(tmp_path, probe, monkeypatch):
    front, _ = clips(drive(tmp_path) / "RecentClips", roles=("front", "back"))
    real_open = os.open

    def deny(target, *args):
        if Path(target).name == front.name:
            raise PermissionError(str(target))
        return real_open(target, *args)

    monkeypatch.setattr(inventory.os, "open", deny)
    bad, good = all_clips(inspect_capture(drive(tmp_path)))
    assert (bad.state, good.state) == (ClipState.UNREADABLE, ClipState.USABLE)


def test_inputs_are_left_alone_and_no_path_leaks(tmp_path, probe):
    root = tmp_path / "private-owner" / "TeslaCam"
    clips(root / "SavedClips" / EVENT, roles=(*FOUR, "roof"))
    clips(root / "RecentClips", roles=("front",), data=b"junk")
    clips(root / "EncryptedClips", roles=("front",))
    (root / "SavedClips" / EVENT / "event.json").write_text('{"est_lat": "0"}')
    (root / "SavedClips" / EVENT / "._x.mp4").write_bytes(b"resource fork")
    before = snapshot(root)
    first, second = inspect_capture(root), inspect_capture(root)
    assert first == second and first.digest == second.digest
    assert snapshot(root) == before
    text = json.dumps(first.to_dict(frames=True)) + repr(first) + repr(second.groups)
    assert "private-owner" not in text and str(tmp_path) not in text
    assert "._x" not in text

    files = resolve_files(root)
    listed = [c.clip_id for c in all_clips(first)] + [e.clip_id for e in first.quarantine]
    assert sorted(files) == sorted(listed)
    for clip in all_clips(first):
        assert files[clip.clip_id].name == clip.name

    with pytest.raises(inventory.CaptureError) as error:
        inspect_capture(tmp_path / "private-owner" / "missing")
    assert "private-owner" not in str(error.value) and error.value.__suppress_context__


def test_manifest_dict_omits_frame_tables_unless_asked(tmp_path, probe):
    clips(drive(tmp_path) / "RecentClips", roles=("front",))
    manifest = inspect_capture(drive(tmp_path))
    short = manifest.to_dict()["groups"][0]["clips"][0]
    assert short["video"]["frame_count"] == 3 and "pts" not in short["video"]
    assert short["state"] == "usable" and short["video"]["time_base"] == [1, 36000]
    full = manifest.to_dict(frames=True)["groups"][0]["clips"][0]
    assert full["video"]["pts"] == [0, 1001, 2002]
    assert manifest.to_dict()["digest"] == manifest.digest
    assert len(only_clip(manifest).video.pts) == 3 * 8


@pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="FFmpeg is not installed"
)
def test_with_real_ffmpeg(tmp_path):
    folder = drive(tmp_path) / "RecentClips"
    folder.mkdir(parents=True)
    front, back, left = (folder / f"{STAMP}-{r}.mp4" for r in FOUR[:3])

    def ffmpeg(*args):
        subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=30)

    source = ("-f", "lavfi", "-i", "testsrc=size=128x96:rate=10:duration=1")
    codec = ("-c:v", "mpeg4" if not _has_encoder("libx264") else "libx264")
    # Uneven gaps between frames: a variable frame rate.
    ffmpeg(*source, "-vf", "setpts=N*N*100", "-fps_mode", "vfr", *codec, str(front))
    ffmpeg("-display_rotation", "90", "-i", str(front), "-c", "copy", str(back))
    # A playlist that points at a real clip, wearing a clip's name.
    left.write_text(f"ffconcat version 1.0\nfile '{front.name}'\n")
    first, second, third = all_clips(inspect_capture(drive(tmp_path)))
    if not _has_encoder("libx264"):
        assert first.state is ClipState.UNSUPPORTED
        return
    assert first.state is second.state is ClipState.USABLE
    pts = list(first.video.timestamps())
    assert len(pts) == 10 and len({b - a for a, b in zip(pts, pts[1:], strict=False)}) > 1
    assert (first.video.rotation, second.video.rotation) == (0, 90)
    assert third.state is ClipState.CORRUPT


def _has_encoder(name: str) -> bool:
    out = subprocess.run(["ffmpeg", "-v", "quiet", "-encoders"], capture_output=True, timeout=30)
    return name.encode() in out.stdout


def test_stray_videos_and_extra_folders_are_not_a_second_drive(tmp_path, probe):
    clips(drive(tmp_path) / "SavedClips" / EVENT, roles=("front",))
    clips(drive(tmp_path) / "SavedClips" / EVENT / "private copy", roles=("front",))
    clips(drive(tmp_path) / "SavedClips" / "renamed by owner", roles=("front",))
    (tmp_path / "holiday.mp4").write_bytes(MP4)
    manifest = inspect_capture(tmp_path)
    assert reasons(manifest) == [("holiday.mp4", "unrecognised_name")]
    events = [group.event for group in manifest.groups]
    assert len(set(events)) == 3 and EVENT in events
    assert "owner" not in repr(manifest) and "private copy" not in repr(manifest)


def test_nothing_under_an_encrypted_folder_is_opened(tmp_path, probe):
    clips(drive(tmp_path) / "EncryptedClips" / "SavedClips" / EVENT, roles=("front",))
    assert only_clip(inspect_capture(drive(tmp_path))).state is ClipState.ENCRYPTED
    assert probe.runs == []


@pytest.mark.parametrize("failing", ["is_dir", "scandir"])
def test_an_unreadable_selection_does_not_name_itself(tmp_path, probe, monkeypatch, failing):
    root = tmp_path / "private-owner"
    root.mkdir()

    def deny(*_, **__):
        raise PermissionError(13, "denied", str(root))

    monkeypatch.setattr(*((Path, "is_dir") if failing == "is_dir" else (os, "scandir")), deny)
    with pytest.raises(inventory.CaptureError) as error:
        inspect_capture(root)
    assert "private-owner" not in str(error.value) and error.value.__suppress_context__


@pytest.mark.skipif(not shutil.which("ffprobe"), reason="FFmpeg is not installed")
@pytest.mark.parametrize(
    "content",
    [
        "ffconcat version 1.0\nfile '{other}'\n",
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n{other}\n#EXT-X-ENDLIST\n",
        "#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:9/x.ts\n",
    ],
)
def test_real_ffprobe_will_not_follow_a_playlist(tmp_path, content):
    """The container check stops these first, so the arguments are tried on their own."""
    other = tmp_path / "other.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:duration=1", str(other)],
        check=True,
        timeout=30,
    )
    path = tmp_path / "clip.mp4"
    path.write_text(content.format(other=other))
    with pytest.raises(inventory._Rejected) as rejected:
        inventory._run(inventory._probe_argv(shutil.which("ffprobe"), path), lambda: False)
    assert rejected.value.state is ClipState.CORRUPT


def test_a_hard_linked_clip_is_refused(tmp_path, probe):
    (outside,) = clips(tmp_path / "outside", roles=("front",))
    folder = drive(tmp_path) / "RecentClips"
    folder.mkdir(parents=True)
    os.link(outside, folder / outside.name)
    assert [entry.reason for entry in inspect_capture(drive(tmp_path)).quarantine] == ["linked"]


def flagged(*packets):
    """A probe reply from (pts, flags) pairs given in file order."""
    reply = probe_json()
    reply["packets"] = [{"stream_index": 0, "pts": pts, "flags": flags} for pts, flags in packets]
    return reply


def test_discarded_packets_are_not_frames_and_keyframes_are_frame_ids(tmp_path, probe):
    front, back = clips(drive(tmp_path) / "RecentClips", roles=("front", "back"))
    # File order differs from presentation order: B-frames. The last packet is never shown.
    probe.replies[front.name] = flagged(
        (0, "K__"), (3003, "___"), (1001, "___"), (2002, "K__"), (4004, "_D_")
    )
    probe.replies[back.name] = flagged((0, "K__"), (1001, "___"))
    first, second = all_clips(inspect_capture(drive(tmp_path)))
    assert list(first.video.timestamps()) == [0, 1001, 2002, 3003]
    assert (first.video.frame_count, first.video.discarded) == (4, (4,))
    assert first.video.keyframes == (0, 2)
    # A clip with no discarded packet keeps its last frame.
    assert (second.video.frame_count, second.video.discarded) == (2, ())
    described = inspect_capture(drive(tmp_path)).to_dict()["groups"][0]["clips"][0]["video"]
    assert (described["discarded"], described["keyframes"]) == ((4,), (0, 2))


def test_the_manifest_says_it_changed_shape(tmp_path, probe):
    clips(drive(tmp_path) / "RecentClips", roles=("front",))
    assert inspect_capture(drive(tmp_path)).schema_version == 2
    assert ":packet=stream_index,pts,flags" in " ".join(probe.runs[0].argv)


def test_a_clip_of_only_discarded_packets_is_corrupt(tmp_path, probe):
    (path,) = clips(drive(tmp_path) / "RecentClips", roles=("front",))
    probe.replies[path.name] = flagged((0, "_D_"))
    assert only_clip(inspect_capture([path])).state is ClipState.CORRUPT
