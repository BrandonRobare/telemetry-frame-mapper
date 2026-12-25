from __future__ import annotations

import argparse
import subprocess
from datetime import datetime
from pathlib import Path

import pytest

from drone_video_geotagger import cli, pipeline
from drone_video_geotagger.exiftool import write_exif
from drone_video_geotagger.frames import FrameTag
from drone_video_geotagger.telemetry import TelemetryPoint
from drone_video_geotagger.video import (
    extract_srt,
    parse_video_duration,
    parse_video_start,
    probe_video,
)


def _tag(tmp_path: Path) -> FrameTag:
    frame = tmp_path / "frame_00001.jpg"
    frame.write_bytes(b"jpg")
    return FrameTag(
        source=frame,
        target=frame,
        frame_index=1,
        seconds=0.0,
        lat=35.0,
        lon=-80.0,
        rel_alt_m=10.0,
        abs_alt_m=110.0,
        timestamp=None,
    )


def test_extract_srt_missing_ffmpeg_reports_install_guidance(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="ffmpeg executable not found"):
        extract_srt("/missing/bin/ffmpeg", tmp_path / "flight.mp4", tmp_path / "flight.srt")


def test_extract_srt_selects_first_subtitle_stream(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """SRT extraction must select the subtitle track, not a hardcoded index (#685)."""
    seen: list[str] = []

    def fake_run(argv, **kwargs):
        seen.extend(argv)
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr("drone_video_geotagger.video.subprocess.run", fake_run)

    extract_srt("ffmpeg", tmp_path / "flight.mp4", tmp_path / "flight.srt")

    assert "0:s:0" in seen
    assert "0:2" not in seen


def test_probe_video_missing_ffmpeg_reports_install_guidance(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="ffmpeg executable not found"):
        probe_video("/missing/bin/ffmpeg", tmp_path / "flight.mp4")


def test_write_exif_missing_exiftool_reports_install_guidance(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="exiftool executable not found"):
        write_exif("/missing/bin/exiftool", [_tag(tmp_path)], tmp_path / "exif.args")


def test_parse_video_duration_reads_ffmpeg_output() -> None:
    output = "Duration: 00:01:40.125, start: 0.000000, bitrate: 42 kb/s"

    assert parse_video_duration(output) == pytest.approx(100.125)


def test_parsers_return_none_for_absent_metadata() -> None:
    assert parse_video_duration("") is None
    assert parse_video_start("") is None


@pytest.mark.parametrize(
    ("creation_time", "expected"),
    [
        ("2024-06-01T12:00:00.000000-04:00", "2024-06-01T12:00:00-04:00"),
        ("2024-06-01T12:00:00.000000-0700", "2024-06-01T12:00:00-07:00"),
        ("2024-06-01 12:00:00.000000-04:00", "2024-06-01T12:00:00-04:00"),
        ("2024-06-01T12:00:00.000000+0530", "2024-06-01T12:00:00+05:30"),
        ("2024-06-01T12:00:00.000000Z", "2024-06-01T12:00:00+00:00"),
    ],
)
def test_parse_video_start_reads_creation_time_offsets(creation_time: str, expected: str) -> None:
    ffmpeg_output = f"""\
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'flight.mp4':
  Metadata:
    creation_time   : {creation_time}
"""

    assert parse_video_start(ffmpeg_output) == datetime.fromisoformat(expected)


def test_parse_video_start_rejects_creation_time_without_time_of_day() -> None:
    with pytest.raises(ValueError, match="creation_time.*time of day"):
        parse_video_start("    creation_time   : 2024-06-01\n")


@pytest.mark.parametrize("frame_rate", [None, 1.0])
def test_headless_and_interactive_geotag_probe_the_video_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, frame_rate: float | None
) -> None:
    video = tmp_path / "-y =SUM(A1) $(touch x);.mp4"
    video.write_bytes(b"video")
    frames_dir = tmp_path / "frames"
    frames_dir.mkdir()
    (frames_dir / "frame_000001.jpg").write_bytes(b"jpg")
    calls: list[list[str]] = []

    def fake_run(argv, **kwargs):
        assert not kwargs.get("shell")
        calls.append(argv)
        if "-map" in argv:
            Path(argv[-1]).write_text(
                "1\n00:00:00,000 --> 00:00:01,000\n"
                "[latitude: -35.5] [longitude: -80.25] [rel_alt: 10.0]\n"
                "\n2\n00:00:01,000 --> 00:00:02,000\n"
                "[latitude: -35.6] [longitude: -80.35] [rel_alt: 11.0]\n"
            )
            return subprocess.CompletedProcess(argv, 0, "", "")
        return subprocess.CompletedProcess(
            argv, 1, "", "creation_time : 2024-06-01T12:00:00-0430\nDuration: 00:00:01.00,"
        )

    monkeypatch.setattr("drone_video_geotagger.video.subprocess.run", fake_run)
    monkeypatch.setattr(cli, "write_exif", lambda exiftool, tags, exif_args: None)
    interactive = [
        f"--video={video}",
        f"--frames={frames_dir}",
        "--takeoff-altitude=5",
        f"--output={tmp_path / 'interactive'}",
    ]
    if frame_rate is not None:
        interactive.append(f"--frame-rate={frame_rate}")

    assert cli.main(interactive) == 0
    interactive_calls = calls.copy()
    calls.clear()
    spec = pipeline.GeotagSpec(
        video=video,
        frames=frames_dir,
        takeoff_altitude=5.0,
        output=tmp_path / "headless",
        frame_rate=frame_rate,
    )
    pipeline._run_geotag(spec, dry_run=False)

    for seen in (interactive_calls, calls):
        extraction, probe = seen
        assert "0:s:0" in extraction
        assert probe == ["ffmpeg", "-hide_banner", "-i", str(video.resolve())]
    rows = [
        (tmp_path / name / "frame_geotags.csv").read_text().replace(str(tmp_path / name), "OUT")
        for name in ("interactive", "headless")
    ]
    assert rows[0] == rows[1]
    assert "2024-06-01T16:30:00+00:00" in rows[0]


def test_cli_run_probes_the_video_argument(monkeypatch, tmp_path: Path) -> None:
    video = tmp_path / "flight.mp4"
    video.write_bytes(b"video")
    frames_dir = tmp_path / "frames"
    frames_dir.mkdir()
    srt = tmp_path / "flight.srt"
    srt.write_text("telemetry")

    seen: dict[str, Path] = {}

    def fake_probe_video(ffmpeg: str, video_arg: Path):
        seen["ffmpeg"] = Path(ffmpeg)
        seen["video"] = video_arg
        return ""

    monkeypatch.setattr(cli, "parse_srt", lambda path: [TelemetryPoint(0.0, 1.0, 2.0, 3.0, 4.0)])
    monkeypatch.setattr(cli, "collect_frames", lambda path: [(path / "frame_00001.jpg", 1)])
    monkeypatch.setattr(
        cli, "infer_frame_rate", lambda frames, end_s, duration_s, start_number: 1.0
    )
    monkeypatch.setattr(cli, "probe_video", fake_probe_video)
    monkeypatch.setattr(cli, "build_frame_tags", lambda **kwargs: [])
    monkeypatch.setattr(cli, "copy_frames", lambda tags: None)
    monkeypatch.setattr(cli, "write_audit_csv", lambda tags, audit_csv: None)
    monkeypatch.setattr(cli, "write_exif", lambda exiftool, tags, exif_args: None)

    args = argparse.Namespace(
        video=video,
        frames=frames_dir,
        takeoff_altitude=10.0,
        output=tmp_path / "out",
        srt=srt,
        frame_rate=None,
        start_number=1,
        ffmpeg="ffmpeg",
        exiftool="exiftool",
        in_place=False,
    )

    assert cli.run(args) == 0
    assert seen["video"] == video


@pytest.mark.parametrize("tool", ["ffmpeg", "exiftool"])
def test_a_hung_tool_is_stopped_and_reported(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, tool: str
) -> None:
    def hung(argv, *, timeout, **_kwargs):
        assert timeout > 0
        raise subprocess.TimeoutExpired(argv, timeout)

    monkeypatch.setattr(subprocess, "run", hung)

    with pytest.raises(RuntimeError, match=f"{tool} did not finish"):
        if tool == "ffmpeg":
            probe_video("ffmpeg", tmp_path / "flight.mp4")
        else:
            write_exif("exiftool", [_tag(tmp_path)], tmp_path / "exif.args")
