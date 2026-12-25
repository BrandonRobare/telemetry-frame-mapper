"""Optional telemetry carried inside H.264 clips, one sample per shown frame.

The protobuf field numbers and types are those of Tesla's public dashcam tools; the reader is
written here and copies none of their code, schema file or text, which carry no licence.
"""

from __future__ import annotations

import json
import math
import shutil
import struct
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import BinaryIO

from backend.services.tesla import inventory
from backend.services.tesla.inventory import Cancel, CaptureError, Clip

MAX_HEAD = 4096  # bytes read from the start of a packet; telemetry precedes the picture
MAX_NALS = 16  # units walked before the picture data
MAX_MESSAGES = 8  # user-data messages in one packet
_VERSIONS = {1}
_MARKER = b"BBBi"  # precedes the protobuf message in Tesla's user data
_ENTRIES = "stream=index,nal_length_size:packet=stream_index,pts,pos,size,flags"


class EvidenceError(CaptureError):
    """A clip no longer matches the manifest. Messages never contain paths."""


class SampleStatus(StrEnum):
    MISSING = "missing"
    UNSUPPORTED_CODEC = "unsupported_codec"
    UNSUPPORTED_VERSION = "unsupported_version"
    CORRUPT = "corrupt"
    CONFLICTING = "conflicting"
    USABLE = "usable"


@dataclass(frozen=True)
class Sample:
    """None means absent: the wire format omits zeros, so it is either zero or not sent."""

    status: SampleStatus
    sequence: int | None = None
    gear: int | None = None
    speed_mps: float | None = None
    accelerator: float | None = None
    steering_deg: float | None = None
    left_indicator: int | None = None
    right_indicator: int | None = None
    brake: int | None = None
    assist: int | None = None
    latitude_deg: float | None = field(default=None, repr=False)
    longitude_deg: float | None = field(default=None, repr=False)
    heading_deg: float | None = None
    ax_mps2: float | None = None
    ay_mps2: float | None = None
    az_mps2: float | None = None


# number: (Sample attribute, wire type, lowest, highest)
_FIELDS = {
    2: ("gear", 0, 0, 15),
    3: ("sequence", 0, 0, 2**64 - 1),
    4: ("speed_mps", 5, -150.0, 150.0),
    5: ("accelerator", 5, 0.0, 100.0),
    6: ("steering_deg", 5, -2000.0, 2000.0),
    7: ("left_indicator", 0, 0, 1),
    8: ("right_indicator", 0, 0, 1),
    9: ("brake", 0, 0, 1),
    10: ("assist", 0, 0, 15),
    11: ("latitude_deg", 1, -90.0, 90.0),
    12: ("longitude_deg", 1, -180.0, 180.0),
    13: ("heading_deg", 1, -360.0, 360.0),
    14: ("ax_mps2", 1, -200.0, 200.0),
    15: ("ay_mps2", 1, -200.0, 200.0),
    16: ("az_mps2", 1, -200.0, 200.0),
}


@dataclass(frozen=True)
class ClipTelemetry:
    clip_id: str
    sha256: str
    samples: tuple[Sample, ...] = field(repr=False)  # by native frame ID
    problem: str | None = None  # why nothing could be read at all

    def counts(self) -> dict[str, int]:
        return dict(sorted(Counter(str(s.status) for s in self.samples).items()))

    @property
    def position_present(self) -> bool:
        return any(None not in (s.latitude_deg, s.longitude_deg) for s in self.samples)


class _Corrupt(Exception):
    pass


def _need(ok: bool) -> None:
    if not ok:
        raise _Corrupt


def _varint(data: bytes, at: int) -> tuple[int, int]:
    value = 0
    for shift in range(0, 70, 7):
        _need(at < len(data))
        byte = data[at]
        at += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            _need(value < 2**64)
            return value, at
    raise _Corrupt


def _wire_fields(data: bytes) -> dict[int, tuple[int, int | float]]:
    """Protobuf wire format. Unknown fields are skipped, a repeated field keeps its last value."""
    out, at = {}, 0
    while at < len(data):
        tag, at = _varint(data, at)
        number, wire = tag >> 3, tag & 7
        _need(number > 0 and wire in (0, 1, 2, 5))
        if number in _FIELDS:
            _need(wire == _FIELDS[number][1])
        elif number == 1:
            _need(wire == 0)
        if wire == 0:
            value, at = _varint(data, at)
        elif wire == 2:
            length, at = _varint(data, at)
            _need(length <= len(data) - at)
            at += length
            continue
        else:
            size = 8 if wire == 1 else 4
            _need(size <= len(data) - at)
            (value,) = struct.unpack_from("<d" if wire == 1 else "<f", data, at)
            at += size
        out[number] = wire, value
    return out


def _sample(proto: bytes) -> Sample:
    values = _wire_fields(proto)
    if values.get(1, (0, 0))[1] not in _VERSIONS:
        return Sample(SampleStatus.UNSUPPORTED_VERSION)
    kept = {}
    for number, (_, value) in values.items():
        if number in _FIELDS:
            name, _, low, high = _FIELDS[number]
            if math.isfinite(value) and low <= value <= high:
                kept[name] = value
    return Sample(SampleStatus.USABLE, **kept)


def _extended(data: bytes, at: int) -> tuple[int, int]:
    """An SEI type or size: any number of 0xFF bytes, then one more byte."""
    total = 0
    while at < len(data):
        total += data[at]
        at += 1
        if data[at - 1] != 0xFF:
            return total, at
    raise _Corrupt


def _sei(unit: bytes) -> Iterator[bytes]:
    """The protobuf messages in one SEI unit, its header byte excluded."""
    body = unit.replace(b"\x00\x00\x03", b"\x00\x00").rstrip(b"\x00")
    _need(body.endswith(b"\x80"))
    body, at, seen = body[:-1], 0, 0
    while at < len(body):
        kind, at = _extended(body, at)
        size, at = _extended(body, at)
        _need(size <= len(body) - at and seen < MAX_MESSAGES)
        payload, at, seen = body[at : at + size], at + size, seen + 1
        if kind == 5 and payload.startswith(_MARKER):
            yield payload[len(_MARKER) :]


def _messages(head: bytes, size: int, prefix: int) -> list[bytes]:
    """Walk the length-prefixed units up to the picture data."""
    found, at = [], 0
    for _ in range(MAX_NALS):
        if at == size:
            return found
        start = at + prefix
        _need(start < len(head))
        length = int.from_bytes(head[at:start])
        _need(0 < length <= size - start)
        kind = head[start] & 0x1F
        if 1 <= kind <= 5:
            return found
        if kind == 6:
            _need(length <= len(head) - start)
            found += _sei(head[start + 1 : start + length])
            _need(len(found) <= MAX_MESSAGES)
        at = start + length
    raise _Corrupt


def _frame(head: bytes, size: int, prefix: int) -> Sample:
    try:
        distinct = set(_messages(head, size, prefix))
        samples = [_sample(proto) for proto in distinct]
    except _Corrupt:
        return Sample(SampleStatus.CORRUPT)
    if not samples:
        return Sample(SampleStatus.MISSING)
    return samples[0] if len(samples) == 1 else Sample(SampleStatus.CONFLICTING)


def _head(stream: BinaryIO, position: int, length: int) -> bytes:
    stream.seek(position)
    return stream.read(length)


@contextmanager
def verified(path: Path, clip: Clip, cancel: Cancel) -> Iterator[tuple[BinaryIO, int]]:
    """Open a clip as the inventory does; its bytes must match the manifest before and after."""
    changed = EvidenceError("a clip changed since it was inspected; inspect the capture again")
    try:
        stream, info = inventory._open(path, path.parent)
        with stream:
            if info.st_size > inventory.MAX_FILE_BYTES:
                raise changed
            if inventory._sha256(stream, cancel) != clip.sha256:
                raise changed
            yield stream, info.st_size
            if not inventory._unchanged(stream, path, info):
                raise changed
    except (inventory._Rejected, OSError):
        raise changed from None


def _packets(output: bytes, clip: Clip, file_size: int) -> tuple[int, list[tuple[int, int, int]]]:
    """(NAL length size, (position, size) by native frame ID)."""
    data = json.loads(output)
    stream = next(s for s in data["streams"] if s["index"] == clip.video.index)
    prefix = int(stream["nal_length_size"])
    _need(1 <= prefix <= 4)
    frames = {pts: index for index, pts in enumerate(clip.video.timestamps())}
    found = [None] * len(frames)
    for packet in data["packets"]:
        if packet.get("stream_index") != clip.video.index or "D" in packet.get("flags", ""):
            continue
        frame = frames[packet["pts"]]
        position, size = int(packet["pos"]), int(packet["size"])
        _need(found[frame] is None and position >= 0 and 0 < size <= file_size - position)
        found[frame] = position, size
    _need(None not in found)
    return prefix, found


def _samples(stream: BinaryIO, file_size: int, path: Path, clip: Clip, cancel: Cancel):
    ffprobe = shutil.which("ffprobe")
    inventory._require(ffprobe is not None, inventory.ClipState.NOT_PROBED)
    output = inventory._run(inventory._probe_argv(ffprobe, path, _ENTRIES), cancel)
    try:
        prefix, packets = _packets(output, clip, file_size)
    except (
        _Corrupt,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        StopIteration,
        RecursionError,
    ):
        raise inventory._Rejected(inventory.ClipState.CORRUPT) from None
    for position, size in packets:
        inventory._check(cancel)
        yield _frame(_head(stream, position, min(size, MAX_HEAD)), size, prefix)


def read_telemetry(path: Path, clip: Clip, *, cancel: Cancel = lambda: False) -> ClipTelemetry:
    """One sample for each frame of an inspected clip. ``path`` comes from ``resolve_files``."""
    if clip.video is None or clip.sha256 is None:
        raise EvidenceError("only a usable clip can be read")
    samples, problem = (), None
    with verified(path, clip, cancel) as (stream, size):
        if clip.video.codec != "h264":
            samples = (Sample(SampleStatus.UNSUPPORTED_CODEC),) * clip.video.frame_count
        else:
            try:
                samples = tuple(_samples(stream, size, path, clip, cancel))
            except inventory._Rejected as rejected:
                problem = str(rejected.state)
    return ClipTelemetry(clip.clip_id, clip.sha256, samples, problem)
