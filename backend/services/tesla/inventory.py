"""Read-only inventory of TeslaCam folders and clips.

``inspect_capture`` returns a manifest that holds no paths. ``resolve_files`` is the private
half: it maps the manifest's opaque clip IDs back to files on this machine.

Layout relied on: ``TeslaCam/{RecentClips,SavedClips,SentryClips}``, event folders (and, on newer
software, RecentClips day folders), clips named ``YYYY-MM-DD_HH-MM-SS-<camera>.mp4`` in the car's
local time, and ``EncryptedClips``, whose contents are never opened.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
from array import array
from collections import Counter
from collections.abc import Callable, Iterator, Sequence
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime
from enum import StrEnum
from fractions import Fraction
from pathlib import Path
from typing import BinaryIO

from backend.core.paths import confine_path

SCHEMA_VERSION = 2
ROLES = ("front", "back", "left_repeater", "right_repeater", "left_pillar", "right_pillar")
_ALIASES = {"rear": "back"}
_PILLARS = {"left_pillar", "right_pillar"}

MAX_CLIPS = 10_000  # about 27 hours of six cameras
MAX_ENTRIES = 100_000  # folder entries walked, clips or not
MAX_FILE_BYTES = 2 * 1024**3
MAX_STREAMS = 8
MAX_PACKETS = 20_000  # a one-minute clip at 36 frames per second has 2,160
MAX_OUTPUT_BYTES = 4 * 1024**2
MAX_BOXES = 1024
PROBE_TIMEOUT_S = 30.0
_MAX_ALLOC = 256 * 1024**2
_MAX_SIDE = 16_384
_CHUNK = 1024**2
_POLL_S = 0.01
_CODECS = ("h264", "hevc")

_STAMP = r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}"
_CLIP = re.compile(rf"({_STAMP})-(.+)\.mp4", re.IGNORECASE | re.ASCII)
_FOLDERS = {
    name.casefold(): name for name in ("RecentClips", "SavedClips", "SentryClips", "EncryptedClips")
}
_ENCRYPTED = "EncryptedClips"

Cancel = Callable[[], bool]
Selection = str | os.PathLike[str] | Sequence[str | os.PathLike[str]]


class CaptureError(ValueError):
    """The selection as a whole cannot be inspected. Messages never contain paths."""


class TooManyClips(CaptureError):
    pass


class InspectionCancelled(RuntimeError):
    pass


class ClipState(StrEnum):
    USABLE = "usable"
    PARTIAL_COPY = "partial_copy"
    CORRUPT = "corrupt"
    UNSUPPORTED = "unsupported"
    ENCRYPTED = "encrypted"
    NOT_PROBED = "not_probed"
    TIMED_OUT = "timed_out"
    TOO_LARGE = "too_large"
    UNREADABLE = "unreadable"
    CHANGED = "changed"


_STATE_TEXT = {
    ClipState.USABLE: "The clip can be used.",
    ClipState.PARTIAL_COPY: "The file stops before the video is complete. Copy it again.",
    ClipState.CORRUPT: (
        "This is not a readable MP4. It may be damaged, or still encrypted by the car. "
        "Try it in the car or at dashcam.tesla.com."
    ),
    ClipState.UNSUPPORTED: "The video format is not supported. H.264 or HEVC is needed.",
    ClipState.ENCRYPTED: (
        "This recording is encrypted. View or decrypt it in the car that recorded it, or at "
        "dashcam.tesla.com, then select the result."
    ),
    ClipState.NOT_PROBED: "ffprobe is not available, so the video was not examined.",
    ClipState.TIMED_OUT: "Examining the video took too long.",
    ClipState.TOO_LARGE: "The file is larger or more complex than a dashcam clip can be.",
    ClipState.UNREADABLE: "The file could not be read.",
    ClipState.CHANGED: "The file changed while it was being read. Inspect it again.",
}

_REASON_TEXT = {
    "missing": "The selected file does not exist.",
    "linked": "Links are not followed. Select the original file or folder.",
    "not_a_file": "This is not a regular file.",
    "unreadable": "This could not be read.",
    "mixed_drives": "The selection covers more than one drive. Select one drive at a time.",
    "unrecognised_name": "The file name is not a TeslaCam clip name.",
    "ambiguous_timestamp": "The time in the file name is not a valid date and time.",
    "unknown_role": "The camera named in the file is not a known one.",
    "duplicate_role": "More than one file claims the same camera at the same time.",
}
_NOT_FILES = {"missing", "linked", "not_a_file", "unreadable"}


@dataclass(frozen=True)
class VideoStream:
    index: int
    track_id: str | None
    codec: str
    width: int
    height: int
    rotation: int  # ffprobe's display-matrix degrees, 0 to 359
    time_base_num: int
    time_base_den: int
    duration_ts: int | None
    # A native frame ID is the index of a shown frame in presentation order, starting at 0.
    # Packets the demuxer marks as discarded are never shown, so they are not frames.
    # Presentation timestamps of the shown frames in time-base units, sorted, packed as signed
    # 64-bit integers: 8 bytes a frame, immutable, and no float or frame-rate assumption.
    pts: bytes = field(repr=False)
    keyframes: tuple[int, ...] = field(default=(), repr=False)  # native frame IDs
    discarded: tuple[
        int, ...
    ] = ()  # positions of discarded packets among this stream's, in file order

    @property
    def time_base(self) -> Fraction:
        return Fraction(self.time_base_num, self.time_base_den)

    @property
    def frame_count(self) -> int:
        return len(self.pts) // 8

    def timestamps(self) -> array:
        return array("q", self.pts)

    def to_dict(self, frames: bool) -> dict:
        out = asdict(self)
        del out["pts"], out["time_base_num"], out["time_base_den"]
        out["time_base"] = [self.time_base_num, self.time_base_den]
        out["frame_count"] = self.frame_count
        out["pts_sha256"] = hashlib.sha256(self.pts).hexdigest()
        if frames:
            out["pts"] = self.timestamps().tolist()
        return out


@dataclass(frozen=True)
class Clip:
    clip_id: str
    name: str
    role: str
    state: ClipState
    size_bytes: int | None = None
    sha256: str | None = None
    video: VideoStream | None = None

    @property
    def message(self) -> str:
        return _STATE_TEXT[self.state]

    def to_dict(self, frames: bool) -> dict:
        video = self.video.to_dict(frames) if self.video else None
        return {**asdict(replace(self, video=None)), "video": video, "message": self.message}


@dataclass(frozen=True)
class ClipGroup:
    """The cameras' files for one timestamp. Never joined with a neighbouring group."""

    folder: str  # RecentClips, SavedClips, SentryClips, EncryptedClips or ""
    event: str  # event folder, "" for loose clips
    timestamp_text: str  # as written in the file names
    local_time: str  # the same as ISO 8601, in the car's local time with no zone
    clips: tuple[Clip, ...]
    missing_roles: tuple[str, ...]

    @property
    def partial(self) -> bool:
        return bool(self.missing_roles)

    def to_dict(self, frames: bool) -> dict:
        out = asdict(replace(self, clips=()))
        return {**out, "clips": [c.to_dict(frames) for c in self.clips], "partial": self.partial}


@dataclass(frozen=True)
class Quarantined:
    clip_id: str
    name: str
    reason: str

    @property
    def message(self) -> str:
        return _REASON_TEXT[self.reason]


@dataclass(frozen=True)
class CaptureManifest:
    schema_version: int
    groups: tuple[ClipGroup, ...]
    quarantine: tuple[Quarantined, ...]
    encrypted_folder: bool

    def _body(self, frames: bool) -> dict:
        return {
            "schema_version": self.schema_version,
            "encrypted_folder": self.encrypted_folder,
            "groups": [group.to_dict(frames) for group in self.groups],
            "quarantine": [{**asdict(q), "message": q.message} for q in self.quarantine],
        }

    @property
    def digest(self) -> str:
        """Covers everything, frame tables included through their own hashes."""
        body = json.dumps(self._body(frames=False), sort_keys=True)
        return hashlib.sha256(body.encode()).hexdigest()

    def to_dict(self, *, frames: bool = False) -> dict:
        """Frame tables are large and left out unless asked for."""
        return {**self._body(frames), "digest": self.digest}

    @classmethod
    def from_dict(cls, data: dict) -> CaptureManifest:
        """The inverse of ``to_dict(frames=True)``; ValueError unless the digest comes back."""
        groups = tuple(
            ClipGroup(
                g["folder"],
                g["event"],
                g["timestamp_text"],
                g["local_time"],
                tuple(_clip_from_dict(c) for c in g["clips"]),
                tuple(g["missing_roles"]),
            )
            for g in data["groups"]
        )
        quarantine = tuple(
            Quarantined(q["clip_id"], q["name"], q["reason"]) for q in data["quarantine"]
        )
        found = cls(data["schema_version"], groups, quarantine, data["encrypted_folder"])
        if found.digest != data["digest"]:
            raise ValueError("the manifest does not match its digest")
        return found


def _clip_from_dict(data: dict) -> Clip:
    v = data["video"]
    video = v and VideoStream(
        v["index"],
        v["track_id"],
        v["codec"],
        v["width"],
        v["height"],
        v["rotation"],
        *v["time_base"],
        v["duration_ts"],
        array("q", v["pts"]).tobytes(),
        tuple(v["keyframes"]),
        tuple(v["discarded"]),
    )
    return Clip(
        data["clip_id"],
        data["name"],
        data["role"],
        ClipState(data["state"]),
        data["size_bytes"],
        data["sha256"],
        video,
    )


@dataclass(frozen=True)
class _Entry:
    path: Path = field(repr=False)
    clip_id: str
    name: str
    folder: str
    event: str
    stamp: str = ""
    local_time: str = ""
    role: str = ""
    reason: str | None = None


@dataclass(frozen=True)
class _Candidate:
    path: Path
    root: Path  # confinement boundary
    problem: str | None = None


class _Rejected(Exception):
    def __init__(self, state: ClipState):
        super().__init__(state)
        self.state = state


def _check(cancel: Cancel) -> None:
    if cancel():
        raise InspectionCancelled("inspection cancelled")


def _identity(info: os.stat_result) -> tuple[int, ...]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _is_link(path: Path) -> bool:
    return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())


def _file_problem(path: Path) -> str | None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return "missing"
    except OSError:
        return "unreadable"
    if stat.S_ISLNK(info.st_mode):
        return "linked"
    if not stat.S_ISREG(info.st_mode):
        return "not_a_file"
    return "linked" if info.st_nlink != 1 else None


def _is_clip_name(name: str) -> bool:
    # "._" files are macOS metadata written beside clips on exFAT drives.
    return name.casefold().endswith(".mp4") and not name.startswith("._")


def _walk(root: Path, cancel: Cancel) -> Iterator[_Candidate | str]:
    """Yield clip candidates, and the name of every file or folder under an encrypted folder."""
    failed: list[OSError] = []
    seen = 0
    for current, folders, files in os.walk(root, onerror=failed.append):
        _check(cancel)
        seen += len(folders) + len(files)
        if seen > MAX_ENTRIES:
            raise TooManyClips("the selection holds too many files to inspect")
        here = Path(current)
        encrypted = any(p.name.casefold() == _ENCRYPTED.casefold() for p in (here, *here.parents))
        if encrypted and (folders or files):
            yield _ENCRYPTED
        for name in list(folders):
            path = here / name
            if _is_link(path):
                yield _Candidate(path, root, "linked")
                folders.remove(name)
            elif _is_clip_name(name):
                yield _Candidate(path, root, "not_a_file")
                folders.remove(name)
        for name in files:
            if _is_clip_name(name):
                yield _Candidate(here / name, root, _file_problem(here / name))
    for error in failed:
        if Path(error.filename) == root:
            raise error
        yield _Candidate(Path(error.filename), root, "unreadable")


def _discover(selection: Selection, cancel: Cancel) -> tuple[list[_Candidate], bool]:
    unusable = CaptureError("select a real, readable folder, or a list of files")
    try:
        if isinstance(selection, str | os.PathLike):
            root = Path(os.path.abspath(selection))
            if _is_link(root) or not root.is_dir():
                raise unusable from None
            found = list(_walk(root, cancel))
            candidates = [c for c in found if isinstance(c, _Candidate)]
            return candidates, len(candidates) < len(found)
        paths = sorted({Path(os.path.abspath(item)) for item in selection})
        return [_Candidate(p, p.parent, _file_problem(p)) for p in paths], False
    except OSError:
        raise unusable from None


def _stamp(text: str) -> str:
    """ISO form of a TeslaCam timestamp, or "" when it is not a real date and time."""
    if not re.fullmatch(_STAMP, text, re.ASCII):
        return ""
    try:
        return datetime.strptime(text, "%Y-%m-%d_%H-%M-%S").isoformat()
    except ValueError:
        return ""


def _layout(path: Path) -> tuple[str, str, Path]:
    """(TeslaCam folder, event, drive root). Only recognised names leave this function."""
    folder = path.parent
    known = [
        (parent, _FOLDERS[parent.name.casefold()])
        for parent in (folder, *folder.parents)
        if parent.name.casefold() in _FOLDERS
    ]
    if not known:
        event = folder.name if _stamp(folder.name) else ""
        return "", event, folder.parent if event else folder
    # Encryption wins over any folder nested inside it. Otherwise the nearest folder decides.
    top, kind = next((pair for pair in reversed(known) if pair[1] == _ENCRYPTED), known[0])
    below = "/".join(folder.relative_to(top).parts)
    if not below or (kind == "RecentClips" and re.fullmatch(r"\d{4}-\d{2}-\d{2}", below)):
        return kind, "", top.parent
    # A renamed or extra folder may be called anything, so only a hash of its name is kept.
    event = below if _stamp(below) else f"folder-{_hash(below)[:8]}"
    return kind, event, top.parent


def _hash(text: str) -> str:
    return hashlib.sha256(os.fsencode(text)).hexdigest()


def _name_entry(entry: _Entry) -> _Entry:
    match = _CLIP.fullmatch(entry.path.name)
    if not match:
        return replace(entry, reason="unrecognised_name")
    stamp, spelled = match[1], match[2].casefold()
    local_time = _stamp(stamp)
    if not local_time:
        return replace(entry, reason="ambiguous_timestamp")
    role = _ALIASES.get(spelled, spelled)
    if role not in ROLES:
        return replace(entry, reason="unknown_role")
    return replace(entry, stamp=stamp, local_time=local_time, role=role)


def _key(entry: _Entry) -> tuple[str, str, str]:
    return entry.folder, entry.event, entry.stamp


def _scan(selection: Selection, cancel: Cancel) -> tuple[list[tuple[_Entry, Path]], bool]:
    """Name, place and quarantine every candidate. Nothing is opened."""
    candidates, encrypted = _discover(selection, cancel)
    if len(candidates) > MAX_CLIPS:
        raise TooManyClips("the selection holds too many clips to inspect")
    layouts = [_layout(c.path) for c in candidates]
    # Only readable files with clip names say which drives are present. A stray video does not.
    roots = {
        root
        for c, (folder, _, root) in zip(candidates, layouts, strict=True)
        if not c.problem and folder != _ENCRYPTED and _CLIP.fullmatch(c.path.name)
    }
    bases = roots or {root for _, _, root in layouts}
    base = next(iter(bases)) if len(bases) == 1 else None
    entries = []
    for candidate, (folder, event, _) in zip(candidates, layouts, strict=True):
        # IDs hash the path inside the drive, so they survive a different mount point.
        same_volume = base is not None and base.drive == candidate.path.drive
        relative = os.path.relpath(candidate.path, base) if same_volume else str(candidate.path)
        relative = Path(relative).as_posix()
        name = candidate.path.name.encode("utf-8", "replace").decode()
        entry = _Entry(candidate.path, _hash(relative)[:32], name, folder, event)
        if candidate.problem:
            entry = replace(entry, reason=candidate.problem)
        elif len(roots) > 1 and _CLIP.fullmatch(name):
            entry = replace(entry, reason="mixed_drives")
        else:
            entry = _name_entry(entry)
        entries.append((entry, candidate.root))
    taken = Counter((_key(e), e.role) for e, _ in entries if not e.reason)
    entries = [
        (replace(e, reason="duplicate_role"), root)
        if not e.reason and taken[_key(e), e.role] > 1
        else (e, root)
        for e, root in entries
    ]
    return entries, encrypted or any(e.folder == _ENCRYPTED for e, _ in entries)


def resolve_files(selection: Selection) -> dict[str, Path]:
    """Private: the file behind each clip ID. Never put the result in an API response."""
    entries, _ = _scan(selection, lambda: False)
    return {e.clip_id: e.path for e, _ in entries if e.reason not in _NOT_FILES}


def _open(path: Path, root: Path) -> tuple[BinaryIO, os.stat_result]:
    """Open a regular, unaliased file read-only, without blocking if it became a FIFO."""
    try:
        confine_path(path, root, reject_aliases=True)
        before = path.lstat()
    except (OSError, ValueError):
        raise _Rejected(ClipState.CHANGED) from None
    if not stat.S_ISREG(before.st_mode):
        raise _Rejected(ClipState.CHANGED)
    flags = os.O_RDONLY
    for name in ("O_NONBLOCK", "O_NOFOLLOW", "O_BINARY"):
        flags |= getattr(os, name, 0)
    try:
        stream = os.fdopen(os.open(path, flags), "rb")
    except OSError:
        raise _Rejected(ClipState.UNREADABLE) from None
    if _identity(os.fstat(stream.fileno())) != _identity(before):
        stream.close()
        raise _Rejected(ClipState.CHANGED)
    return stream, before


def _unchanged(stream: BinaryIO, path: Path, before: os.stat_result) -> bool:
    try:
        now = path.lstat()
    except OSError:
        return False
    return _identity(before) == _identity(now) == _identity(os.fstat(stream.fileno()))


def _container(stream: BinaryIO, size: int) -> None:
    """Walk the top-level MP4 boxes, so that only a complete MP4 is handed to ffprobe."""
    offset, seen = 0, set()
    for index in range(MAX_BOXES):
        if offset == size:
            break
        stream.seek(offset)
        header = stream.read(16)
        kind, length, minimum = header[4:8], int.from_bytes(header[:4]), 8
        if len(header) >= 8 and index == 0 and kind != b"ftyp":
            raise _Rejected(ClipState.CORRUPT)
        if length == 1 and len(header) == 16:
            length, minimum = int.from_bytes(header[8:]), 16
        elif length == 0 and len(header) >= 8:
            length = size - offset
        if len(header) < minimum:
            raise _Rejected(ClipState.PARTIAL_COPY)
        if length < minimum:
            raise _Rejected(ClipState.CORRUPT)
        if length > size - offset:
            raise _Rejected(ClipState.PARTIAL_COPY)
        seen.add(kind)
        offset += length
    else:
        raise _Rejected(ClipState.CORRUPT)
    # The car writes the index (moov) last, so an interrupted copy has none.
    if b"moov" not in seen:
        raise _Rejected(ClipState.PARTIAL_COPY)


_ENTRIES = (
    "stream=index,id,codec_type,codec_name,width,height,time_base,duration_ts"
    ":stream_disposition=attached_pic:stream_side_data=rotation:stream_tags=rotate"
    ":packet=stream_index,pts,flags"
)


def _input_argv(path: Path) -> list[str]:
    """One demuxer, local files only, no external track references."""
    return [
        *("-max_alloc", str(_MAX_ALLOC)),
        *("-protocol_whitelist", "file"),
        *("-format_whitelist", "mov"),
        *("-f", "mov"),
        *("-enable_drefs", "0"),
        *("-use_absolute_path", "0"),
        *("-i", f"file:{path}"),
    ]


def _probe_argv(ffprobe: str, path: Path, entries: str = _ENTRIES) -> list[str]:
    """Nothing is decoded to disk."""
    *options, flag, source = _input_argv(path)
    return [
        ffprobe,
        *("-v", "error"),
        *options,
        *("-max_streams", str(MAX_STREAMS * 2)),
        *("-show_entries", entries),
        *("-of", "json=compact=1"),
        *(flag, source),
    ]


def _run(
    argv: list[str], cancel: Cancel, timeout_s: float | None = None, env: dict | None = None
) -> bytes:
    """Output goes to a temporary file, so a flood can neither fill memory nor block the child."""
    with tempfile.TemporaryFile() as out:
        try:
            process = subprocess.Popen(
                argv, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.DEVNULL, env=env
            )
        except OSError:
            raise _Rejected(ClipState.NOT_PROBED) from None
        deadline = time.monotonic() + (PROBE_TIMEOUT_S if timeout_s is None else timeout_s)
        try:
            while True:
                _check(cancel)
                code = process.poll()
                if os.fstat(out.fileno()).st_size > MAX_OUTPUT_BYTES:
                    raise _Rejected(ClipState.TOO_LARGE)
                if code is not None:
                    break
                if time.monotonic() > deadline:
                    raise _Rejected(ClipState.TIMED_OUT)
                time.sleep(_POLL_S)
        finally:
            if process.poll() is None:
                process.kill()
            process.wait()
        if code:
            raise _Rejected(ClipState.CORRUPT)
        out.seek(0)
        return out.read(MAX_OUTPUT_BYTES)


def _require(ok: bool, state: ClipState = ClipState.CORRUPT) -> None:
    if not ok:
        raise _Rejected(state)


def _integer(value) -> bool:
    return type(value) is int and -(2**63) <= value < 2**63


def _rotation(stream: dict) -> int:
    values = [d["rotation"] for d in stream.get("side_data_list", []) if "rotation" in d]
    values.append(stream.get("tags", {}).get("rotate", 0))
    return round(float(values[0])) % 360


def _video(data: dict) -> VideoStream:
    streams = data["streams"]
    _require(len(streams) <= MAX_STREAMS, ClipState.TOO_LARGE)
    videos = [
        s
        for s in streams
        if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
    ]
    _require(len(videos) == 1, ClipState.UNSUPPORTED)
    (stream,) = videos
    _require(stream.get("codec_name") in _CODECS, ClipState.UNSUPPORTED)
    index, width, height = stream["index"], stream["width"], stream["height"]
    _require(all(_integer(v) and 0 < v <= _MAX_SIDE for v in (width, height)))
    num, den = (int(part) for part in stream["time_base"].split("/"))
    # A tick of a second or more is no video clock. ffprobe substitutes 1/1 for a zero timescale.
    _require(0 < num < den)
    packets = [p for p in data["packets"] if p.get("stream_index") == index]
    _require(len(packets) <= MAX_PACKETS, ClipState.TOO_LARGE)
    discarded = tuple(i for i, p in enumerate(packets) if "D" in p.get("flags", ""))
    shown = [p for p in packets if "D" not in p.get("flags", "")]
    values = [p.get("pts") for p in shown]
    # Negative times are normal with edit lists. Missing or repeated ones are ambiguous.
    _require(bool(values) and all(map(_integer, values)) and len(set(values)) == len(values))
    ordered = sorted(values)
    keys = {p["pts"] for p in shown if "K" in p.get("flags", "")}
    duration = stream.get("duration_ts")
    track = stream.get("id")
    return VideoStream(
        index,
        track if isinstance(track, str) else None,
        stream["codec_name"],
        width,
        height,
        _rotation(stream),
        num,
        den,
        duration if _integer(duration) else None,
        array("q", ordered).tobytes(),
        tuple(i for i, value in enumerate(ordered) if value in keys),
        discarded,
    )


def _probe(ffprobe: str, path: Path, cancel: Cancel) -> VideoStream:
    output = _run(_probe_argv(ffprobe, path), cancel)
    try:
        return _video(json.loads(output))
    except (ValueError, KeyError, TypeError, AttributeError, ArithmeticError, RecursionError):
        raise _Rejected(ClipState.CORRUPT) from None


def _sha256(stream: BinaryIO, cancel: Cancel) -> str:
    digest = hashlib.sha256()
    stream.seek(0)
    while chunk := stream.read(_CHUNK):
        _check(cancel)
        digest.update(chunk)
    return digest.hexdigest()


def _inspect_clip(entry: _Entry, root: Path, ffprobe: str | None, cancel: Cancel) -> Clip:
    clip = Clip(entry.clip_id, entry.name, entry.role, ClipState.ENCRYPTED)
    if entry.folder == _ENCRYPTED:
        return clip
    try:
        stream, info = _open(entry.path, root)
        with stream:
            clip = replace(clip, size_bytes=info.st_size)
            _require(info.st_size <= MAX_FILE_BYTES, ClipState.TOO_LARGE)
            state, video = ClipState.USABLE, None
            digest = _sha256(stream, cancel)
            try:
                _require(ffprobe is not None, ClipState.NOT_PROBED)
                _container(stream, info.st_size)
                video = _probe(ffprobe, entry.path, cancel)
            except _Rejected as rejected:
                state = rejected.state
            _require(_unchanged(stream, entry.path, info), ClipState.CHANGED)
    except _Rejected as rejected:
        return replace(clip, state=rejected.state)
    except OSError:
        return replace(clip, state=ClipState.UNREADABLE)
    return replace(clip, state=state, sha256=digest, video=video)


def inspect_capture(selection: Selection, *, cancel: Cancel = lambda: False) -> CaptureManifest:
    """Inventory a folder or a list of files. Inputs are only ever read."""
    entries, encrypted = _scan(selection, cancel)
    ffprobe = shutil.which("ffprobe")
    grouped: dict[tuple[str, str, str], list[tuple[_Entry, Clip]]] = {}
    for entry, root in sorted(entries, key=lambda pair: (_key(pair[0]), pair[0].clip_id)):
        _check(cancel)
        if not entry.reason:
            clip = _inspect_clip(entry, root, ffprobe, cancel)
            grouped.setdefault(_key(entry), []).append((entry, clip))
    # Four-camera cars have no pillar files, so pillars are only expected once one is seen.
    pillars = any(e.role in _PILLARS for e, _ in entries)
    expected = [role for role in ROLES if pillars or role not in _PILLARS]
    groups = []
    for (folder, event, stamp), members in grouped.items():
        clips = tuple(sorted((c for _, c in members), key=lambda c: ROLES.index(c.role)))
        present = {c.role for c in clips}
        missing = tuple(role for role in expected if role not in present)
        groups.append(ClipGroup(folder, event, stamp, members[0][0].local_time, clips, missing))
    quarantine = tuple(
        sorted(
            (Quarantined(e.clip_id, e.name, e.reason) for e, _ in entries if e.reason),
            key=lambda q: (q.name, q.clip_id),
        )
    )
    return CaptureManifest(SCHEMA_VERSION, tuple(groups), quarantine, encrypted)
