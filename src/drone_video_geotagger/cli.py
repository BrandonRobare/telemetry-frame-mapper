from __future__ import annotations

import argparse
import shutil
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TextIO

from drone_video_geotagger.audit import write_audit_csv
from drone_video_geotagger.exiftool import write_exif
from drone_video_geotagger.frames import (
    DEFAULT_START_NUMBER,
    build_frame_tags,
    collect_frames,
    infer_frame_rate,
)
from drone_video_geotagger.gps_quality import assess_gps_lock, samples_from_telemetry
from drone_video_geotagger.paths import force_utf8_streams
from drone_video_geotagger.telemetry import TelemetryPoint, parse_srt
from drone_video_geotagger.video import (
    extract_srt,
    parse_video_duration,
    parse_video_start,
    probe_video,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="drone-video-geotagger",
        description=(
            "Geotag extracted DJI video frames with GPS EXIF metadata for "
            "WebODM/OpenDroneMap processing."
        ),
    )
    parser.add_argument("--video", type=Path, required=True, help="Path to the source DJI video.")
    parser.add_argument(
        "--frames",
        type=Path,
        required=True,
        help="Folder of extracted JPG frames.",
    )
    parser.add_argument(
        "--takeoff-altitude",
        type=float,
        required=True,
        help="Takeoff altitude in meters above sea level.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="Folder for geotagged copies. Defaults to '<frames>_geotagged'.",
    )
    parser.add_argument(
        "--srt",
        type=Path,
        help="Path to a DJI SRT telemetry file. If missing, the CLI extracts it from the video.",
    )
    parser.add_argument(
        "--frame-rate",
        type=float,
        help="Frame extraction rate in frames per second. If omitted, the CLI estimates it.",
    )
    parser.add_argument(
        "--start-number",
        type=int,
        default=DEFAULT_START_NUMBER,
        help=(
            "Number of the first frame ffmpeg wrote (its -start_number). Frame N is tagged "
            "at (N - start number) / frame rate seconds, so deleted frames shift no others. "
            f"Default: {DEFAULT_START_NUMBER}, ffmpeg's own default."
        ),
    )
    parser.add_argument("--ffmpeg", default="ffmpeg", help="ffmpeg executable path.")
    parser.add_argument("--exiftool", default="exiftool", help="exiftool executable path.")
    parser.add_argument(
        "--in-place",
        action="store_true",
        help="Write EXIF tags into the frame folder instead of making geotagged copies.",
    )
    return parser


def copy_frames(tags) -> None:
    for tag in tags:
        tag.target.parent.mkdir(parents=True, exist_ok=True)
        if tag.source != tag.target:
            shutil.copy2(tag.source, tag.target)


def default_output_dir(frames_dir: Path) -> Path:
    return frames_dir.with_name(f"{frames_dir.name}_geotagged")


def resolve_srt_path(video: Path, output_dir: Path, requested_srt: Path | None) -> Path:
    if requested_srt:
        return requested_srt
    return output_dir / f"{video.stem}.srt"


def warn_gps_lock(
    telemetry: list[TelemetryPoint],
    stream: TextIO | None = None,
    warn: Callable[[str], None] | None = None,
) -> None:
    """Report GPS-lock heuristic warnings for the parsed telemetry, if any."""
    report = assess_gps_lock(samples_from_telemetry(telemetry))
    for warning in report.warnings:
        if warn is not None:
            warn(warning)
        else:
            _print_warning(warning, stream)


def _print_warning(message: str, stream: TextIO | None = None) -> None:
    print(f"WARNING: {message}", file=stream if stream is not None else sys.stderr)


@dataclass(frozen=True)
class GeotagResult:
    frames_tagged: int
    frame_rate: float
    srt_points: int
    output_dir: Path
    audit_csv: Path


def geotag(spec, warn: Callable[[str], None] = _print_warning) -> GeotagResult:
    """The one geotag flow, shared by this CLI and the dvg-pipeline geotag step.

    ``spec`` is anything with the CLI's argument names: the parsed arguments or a
    ``pipeline.GeotagSpec``. Warnings go to ``warn`` as soon as they are found, so
    they are still reported when a later stage fails.
    """
    output_dir = spec.frames if spec.in_place else spec.output or default_output_dir(spec.frames)
    srt_path = resolve_srt_path(spec.video, output_dir, spec.srt)

    if not srt_path.exists():
        extract_srt(spec.ffmpeg, spec.video, srt_path)

    telemetry = parse_srt(srt_path)
    warn_gps_lock(telemetry, warn=warn)
    frames = collect_frames(spec.frames)
    probe = probe_video(spec.ffmpeg, spec.video)
    if spec.frame_rate is None:
        video_duration_s = parse_video_duration(probe)
        frame_rate = infer_frame_rate(
            frames, telemetry[-1].end_s, video_duration_s, start_number=spec.start_number
        )
    else:
        frame_rate = spec.frame_rate
    video_start = parse_video_start(probe)
    if video_start is None:
        warn(
            "ffmpeg did not report a creation_time for the video. "
            "All EXIF timestamps will be skipped."
        )

    tags = build_frame_tags(
        frames=frames,
        telemetry=telemetry,
        output_dir=output_dir,
        frame_rate=frame_rate,
        takeoff_altitude_m=spec.takeoff_altitude,
        video_start=video_start,
        in_place=spec.in_place,
        start_number=spec.start_number,
    )

    copy_frames(tags)
    audit_csv = output_dir / "frame_geotags.csv"
    exif_args = output_dir / "exiftool_geotags.args"
    write_audit_csv(tags, audit_csv)
    write_exif(spec.exiftool, tags, exif_args)

    return GeotagResult(len(tags), frame_rate, len(telemetry), output_dir, audit_csv)


def run(args: argparse.Namespace) -> int:
    result = geotag(args)
    print(f"Frames tagged: {result.frames_tagged}")
    print(f"Frame rate used: {result.frame_rate:g} fps")
    print(f"SRT points used: {result.srt_points}")
    print(f"Output folder: {result.output_dir}")
    print(f"Audit CSV: {result.audit_csv}")
    return 0


def main(argv: list[str] | None = None) -> int:
    force_utf8_streams()
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return run(args)
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
