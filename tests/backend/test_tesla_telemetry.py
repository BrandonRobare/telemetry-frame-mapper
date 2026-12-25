"""H.264 packets built in code, with made-up values. No real footage and no real processes."""

import json
import struct
from pathlib import Path

import pytest

from backend.services.tesla import inventory, telemetry
from backend.services.tesla.inventory import inspect_capture, resolve_files
from backend.services.tesla.telemetry import SampleStatus, read_telemetry
from tests.backend.test_tesla_inventory import FakeProbe, box

pytestmark = pytest.mark.integration

STAMP = "2026-01-02_03-04-05"
# Made-up coordinates that are easy to search for in anything that must not hold them.
LATITUDE, LONGITUDE = 12.3456789, -45.6789123
_VARINT = {1, 2, 3, 7, 8, 9, 10}
_FLOAT = {4, 5, 6}
_NUMBERS = {
    "version": 1,
    "gear": 2,
    "sequence": 3,
    "speed": 4,
    "accelerator": 5,
    "steering": 6,
    "left_indicator": 7,
    "right_indicator": 8,
    "brake": 9,
    "assist": 10,
    "latitude": 11,
    "longitude": 12,
    "heading": 13,
    "ax": 14,
    "ay": 15,
    "az": 16,
}


def varint(value: int) -> bytes:
    out = bytearray()
    while value > 0x7F:
        out.append(value & 0x7F | 0x80)
        value >>= 7
    return bytes([*out, value])


def field(number: int, value, wire: int | None = None) -> bytes:
    wire = wire if wire is not None else 0 if number in _VARINT else 5 if number in _FLOAT else 1
    if wire == 0:
        body = varint(value)
    elif wire == 2:
        body = varint(len(value)) + value
    else:
        body = struct.pack("<f" if wire == 5 else "<d", value)
    return varint(number << 3 | wire) + body


def message(**values) -> bytes:
    """A protobuf message. Zero values are left out, as the wire format does."""
    values = {"version": 1, **values}
    return b"".join(field(_NUMBERS[k], v) for k, v in values.items() if v is not None and v != 0)


def escape(data: bytes) -> bytes:
    out, zeros = bytearray(), 0
    for byte in data:
        if zeros >= 2 and byte <= 3:
            out.append(3)
            zeros = 0
        out.append(byte)
        zeros = zeros + 1 if byte == 0 else 0
    return bytes(out)


def _count(value: int) -> bytes:
    return b"\xff" * (value // 255) + bytes([value % 255])


def sei(*protos: bytes, size: int | None = None) -> bytes:
    """One SEI NAL unit holding one user-data message per protobuf message."""
    body = b""
    for proto in protos:
        payload = b"BBBi" + proto
        body += b"\x05" + _count(len(payload) if size is None else size) + payload
    return b"\x06" + escape(body + b"\x80")


def nal(data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + data


def packet(*protos: bytes, key: bool = False, extra: bytes = b"") -> bytes:
    """Length-prefixed access unit: optional telemetry, then picture data."""
    head = nal(sei(*protos)) if protos else b""
    return head + extra + nal((b"\x65" if key else b"\x41") + bytes(8))


def clip_file(path: Path, packets, pts, *, discard_last=False, codec="h264", timebase=10000, **kw):
    """Write an MP4-shaped file holding the packets, and return the ffprobe reply for it."""
    ftyp = box(b"ftyp", b"mp42" + bytes(4))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(ftyp + box(b"mdat", b"".join(packets)) + box(b"moov", bytes(8)))
    position, listed = len(ftyp) + 8, []
    for index, (data, stamp) in enumerate(zip(packets, pts, strict=True)):
        flags = "K__" if index % 18 == 0 else "___"
        if discard_last and index == len(packets) - 1:
            flags = "_D_"
        listed.append(
            {"stream_index": 0, "pts": stamp, "pos": str(position), "size": str(len(data))}
            | {"flags": flags}
        )
        position += len(data)
    stream = {"index": 0, "codec_type": "video", "codec_name": codec, "nal_length_size": "4"}
    stream |= {"width": 1448, "height": 938, "time_base": f"1/{timebase}"} | kw
    return {"packets": listed, "streams": [stream]}


@pytest.fixture
def probe(monkeypatch):
    fake = FakeProbe()
    monkeypatch.setattr(inventory.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(inventory.subprocess, "Popen", fake)
    return fake


def one_clip(tmp_path, probe, packets, **kw):
    path = tmp_path / "TeslaCam" / "RecentClips" / f"{STAMP}-front.mp4"
    pts = [n * 277 for n in range(len(packets))]
    probe.replies[path.name] = clip_file(path, packets, pts, **kw)
    manifest = inspect_capture(path.parent.parent)
    clip = manifest.groups[0].clips[0]
    return resolve_files(path.parent.parent)[clip.clip_id], clip


def read(tmp_path, probe, *packets, **kw):
    return read_telemetry(*one_clip(tmp_path, probe, list(packets), **kw))


def only(tmp_path, probe, data: bytes):
    (sample,) = read(tmp_path, probe, data).samples
    return sample


FULL = dict(
    gear=1,
    sequence=4321,
    speed=12.5,
    accelerator=30.0,
    steering=-4.25,
    left_indicator=1,
    brake=1,
    assist=2,
    latitude=LATITUDE,
    longitude=LONGITUDE,
    heading=271.5,
    ax=0.5,
    ay=-0.25,
    az=9.75,
)


def test_every_field_is_read_and_coordinates_stay_private(tmp_path, probe):
    result = read(tmp_path, probe, packet(message(**FULL), key=True), discard_last=False)
    (sample,) = result.samples
    assert sample.status is SampleStatus.USABLE
    for name, value in FULL.items():
        attribute = {
            "speed": "speed_mps",
            "steering": "steering_deg",
            "latitude": "latitude_deg",
            "longitude": "longitude_deg",
            "heading": "heading_deg",
            "ax": "ax_mps2",
            "ay": "ay_mps2",
            "az": "az_mps2",
        }.get(name, name)
        assert getattr(sample, attribute) == value, name
    assert sample.right_indicator is None and result.position_present
    text = repr(result) + repr(sample) + repr(result.samples) + json.dumps(result.counts())
    assert "12.34" not in text and "45.67" not in text and str(tmp_path) not in text
    assert result.counts() == {"usable": 1}


def test_an_absent_field_is_not_zero_and_a_sent_zero_stays(tmp_path, probe):
    data = packet(message(sequence=7) + field(4, 0.0))
    sample = only(tmp_path, probe, data)
    assert (sample.speed_mps, sample.accelerator) == (0.0, None)
    assert (sample.latitude_deg, sample.longitude_deg, sample.heading_deg) == (None, None, None)
    assert not read(tmp_path, probe, data).position_present


def test_missing_and_discarded_packets(tmp_path, probe):
    packets = [packet(message(sequence=1)), packet(), packet(message(sequence=3))]
    result = read(tmp_path, probe, *packets, discard_last=True)
    assert [s.status for s in result.samples] == [SampleStatus.USABLE, SampleStatus.MISSING]


def test_other_user_data_is_not_telemetry(tmp_path, probe):
    other = bytes(range(16)) + b"encoder settings " * 30
    data = nal(b"\x06\x05" + _count(len(other)) + other + b"\x80") + packet()
    assert only(tmp_path, probe, data).status is SampleStatus.MISSING


def test_two_messages_agree_or_conflict(tmp_path, probe):
    first, second = message(sequence=1), message(sequence=2)
    same = only(tmp_path, probe, packet(first, first))
    assert (same.status, same.sequence) == (SampleStatus.USABLE, 1)
    both = only(tmp_path, probe, packet(first, second))
    assert (both.status, both.sequence) == (SampleStatus.CONFLICTING, None)
    two_units = nal(sei(first)) + packet(second)
    assert only(tmp_path, probe, two_units).status is SampleStatus.CONFLICTING


@pytest.mark.parametrize("version", [0, 2, 2**40])
def test_an_unknown_version_is_not_guessed_at(tmp_path, probe, version):
    sample = only(tmp_path, probe, packet(message(version=version, sequence=9, speed=3.0)))
    assert (sample.status, sample.sequence) == (SampleStatus.UNSUPPORTED_VERSION, None)


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("speed", float("nan")),
        ("speed", float("inf")),
        ("speed", 1e9),
        ("accelerator", -5.0),
        ("steering", 1e6),
        ("latitude", 91.0),
        ("longitude", float("-inf")),
        ("heading", 1000.0),
        ("ax", float("nan")),
        ("gear", 99),
        ("brake", 7),
    ],
)
def test_impossible_values_are_dropped_one_field_at_a_time(tmp_path, probe, name, value):
    sample = only(tmp_path, probe, packet(message(sequence=5) + field(_NUMBERS[name], value)))
    assert (sample.status, sample.sequence) == (SampleStatus.USABLE, 5)
    assert [v for k, v in vars(sample).items() if k not in ("status", "sequence")] == [None] * 14


def test_unknown_and_repeated_fields(tmp_path, probe):
    unknown = field(99, 1, 0) + field(100, b"abc", 2) + field(101, 1.0, 1) + field(102, 1.0, 5)
    sample = only(tmp_path, probe, packet(message(sequence=5) + unknown + field(3, 6)))
    assert (sample.status, sample.sequence) == (SampleStatus.USABLE, 6)


HOSTILE = {
    "truncated varint": message() + b"\x18\x80",
    "overlong varint": message() + b"\x18" + b"\x80" * 10 + b"\x01",
    "varint past 64 bits": message() + b"\x18" + b"\xff" * 9 + b"\x7f",
    "truncated float": message() + b"\x25\x00",
    "length past the end": message() + b"\x32\x7f",
    "wrong wire type": message() + field(3, 1.0, 1),
    "group wire type": message() + b"\x1b",
    "field zero": message() + b"\x00\x00",
}


@pytest.mark.parametrize("proto", HOSTILE.values(), ids=HOSTILE)
def test_hostile_protobuf_is_corrupt(tmp_path, probe, proto):
    assert only(tmp_path, probe, packet(proto)).status is SampleStatus.CORRUPT


@pytest.mark.parametrize(
    "data",
    [
        nal(sei(message(), size=200)) + packet(),
        struct.pack(">I", 10**9) + b"\x06\x05",
        struct.pack(">I", 0) + packet(),
        nal(b"\x06\x05\xff\xff") + packet(),
        nal(b"\x06\x05\x01a") + packet(),
        b"\x00\x00",
        nal(b"\x06" + bytes(10_000)) + packet(),
        nal(b"\x0c" + bytes(10_000)) + packet(),
        packet(*[message(sequence=1)] * 3000),
        nal(b"\x09\x10") * 1000 + packet(),
    ],
    ids=[
        "size past the end",
        "unit past the end",
        "empty unit",
        "endless size",
        "no stop bit",
        "short prefix",
        "huge telemetry unit",
        "picture out of reach",
        "thousands of messages",
        "thousands of units",
    ],
)
def test_hostile_packets_are_corrupt(tmp_path, probe, data):
    assert only(tmp_path, probe, data).status is SampleStatus.CORRUPT


@pytest.mark.parametrize("sequence", [0x030000, 0x0000030000, 3 << 56, 2**64 - 1])
def test_emulation_prevention_is_removed(tmp_path, probe, sequence):
    # A trailing zero double puts the escape at the very end of the message.
    proto = message(sequence=sequence) + field(101, bytes(8), 2)
    assert b"\x00\x00\x03" in sei(proto)
    sample = only(tmp_path, probe, packet(proto))
    assert (sample.status, sample.sequence) == (SampleStatus.USABLE, sequence)


def test_only_the_head_of_a_large_packet_is_read(tmp_path, probe, monkeypatch):
    data = nal(sei(message(sequence=2))) + nal(b"\x65" + bytes(200_000))
    path, clip = one_clip(tmp_path, probe, [data])
    sizes = []
    real = telemetry._head

    def spy(stream, position, length):
        out = real(stream, position, length)
        sizes.append(len(out))
        return out

    monkeypatch.setattr(telemetry, "_head", spy)
    assert read_telemetry(path, clip).samples[0].sequence == 2
    assert sizes == [telemetry.MAX_HEAD]


def test_hevc_is_not_parsed(tmp_path, probe, monkeypatch):
    path, clip = one_clip(tmp_path, probe, [packet(message(sequence=1))] * 3, codec="hevc")
    runs = len(probe.runs)
    result = read_telemetry(path, clip)
    assert result.counts() == {"unsupported_codec": 3} and len(probe.runs) == runs


def test_changed_bytes_are_refused(tmp_path, probe):
    path, clip = one_clip(tmp_path, probe, [packet(message(sequence=1))])
    path.write_bytes(path.read_bytes()[:-1] + b"\x01")
    with pytest.raises(telemetry.EvidenceError) as error:
        read_telemetry(path, clip)
    assert str(tmp_path) not in str(error.value) and STAMP not in str(error.value)
    path.unlink()
    with pytest.raises(telemetry.EvidenceError):
        read_telemetry(path, clip)


def test_a_change_during_the_read_is_refused(tmp_path, probe):
    path, clip = one_clip(tmp_path, probe, [packet(message(sequence=1))])
    probe.on_start = lambda _: path.open("ab").write(b"more")
    with pytest.raises(telemetry.EvidenceError):
        read_telemetry(path, clip)


@pytest.mark.parametrize(
    ("reply", "problem"),
    [
        ("fail", "corrupt"),
        ("hang", "timed_out"),
        (b"not json", "corrupt"),
        ({"streams": [], "packets": []}, "corrupt"),
        (b" " * (inventory.MAX_OUTPUT_BYTES + 1), "too_large"),
    ],
)
def test_a_failed_probe_is_a_stated_problem(tmp_path, probe, monkeypatch, reply, problem):
    monkeypatch.setattr(inventory, "PROBE_TIMEOUT_S", 0.05)
    path, clip = one_clip(tmp_path, probe, [packet(message(sequence=1))])
    probe.replies[path.name] = reply
    result = read_telemetry(path, clip)
    assert (result.problem, result.samples) == (problem, ())


def test_packets_that_do_not_match_the_manifest_are_refused(tmp_path, probe):
    path, clip = one_clip(tmp_path, probe, [packet(message(sequence=1))] * 2)
    probe.replies[path.name]["packets"][1]["pts"] = 12345
    assert read_telemetry(path, clip).problem == "corrupt"
    probe.replies[path.name]["packets"][1]["pts"] = 277
    probe.replies[path.name]["packets"][1]["size"] = str(10**9)
    assert read_telemetry(path, clip).problem == "corrupt"


def test_cancel(tmp_path, probe):
    path, clip = one_clip(tmp_path, probe, [packet(message(sequence=1))])
    probe.replies[path.name] = "hang"
    runs = len(probe.runs)
    with pytest.raises(inventory.InspectionCancelled):
        read_telemetry(path, clip, cancel=lambda: len(probe.runs) > runs)
    assert probe.runs[-1].process.killed and probe.runs[-1].process.waited
