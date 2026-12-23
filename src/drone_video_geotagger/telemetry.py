from __future__ import annotations

import re
import warnings
from bisect import bisect_left, bisect_right
from collections.abc import Callable
from dataclasses import dataclass, replace
from itertools import accumulate
from pathlib import Path


@dataclass(frozen=True)
class TelemetryPoint:
    start_s: float
    end_s: float
    lat: float
    lon: float
    rel_alt_m: float
    # Set when the source carried only an absolute (above sea level) altitude, such as a
    # bare "[altitude: 449.9]". rel_alt_m then repeats that unresolved number until
    # resolve_altitudes() subtracts the launch elevation.
    abs_alt_m: float | None = None


def parse_srt_time(value: str) -> float:
    try:
        hours, minutes, rest = value.split(":")
        seconds, millis = rest.split(",")
        return (
            int(hours) * 3600
            + int(minutes) * 60
            + int(seconds)
            + int(millis.ljust(3, "0")[:3]) / 1000.0
        )
    except ValueError as exc:
        raise ValueError(f"Unrecognized SRT timecode: {value!r}") from exc


def parse_srt_text(text: str) -> list[TelemetryPoint]:
    time_re = re.compile(r"(\d{2}:\d{2}:\d{2},\d+)\s+-->\s+(\d{2}:\d{2}:\d{2},\d+)")
    gps_re = re.compile(
        r"GPS\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*"
        r"([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*\)"
    )
    height_re = re.compile(r"(?:^|,\s*)H\s+([+-]?\d+(?:\.\d+)?)m")
    # gt?itude also accepts "longtitude", DJI GO 4's own long-standing misspelling.
    key_value_re = re.compile(
        r"\b(lat(?:itude)?|lon(?:gt?itude)?|rel[_\s-]?alt(?:itude)?|alt(?:itude)?)\b"
        r"\s*[:=]\s*([+-]?\d+(?:\.\d+)?)",
        re.IGNORECASE,
    )

    points: list[TelemetryPoint] = []
    current_start = current_end = None
    timed_blocks = 0
    telemetry_like_lines = 0
    partial_blocks = 0

    for raw_line in text.splitlines():
        line = re.sub(r"<[^<]+?>", "", raw_line).strip()
        if not line:
            current_start = current_end = None
            continue

        time_match = time_re.search(line)
        if time_match:
            current_start = parse_srt_time(time_match.group(1))
            current_end = parse_srt_time(time_match.group(2))
            timed_blocks += 1
            continue

        gps_match = gps_re.search(line)
        if gps_match and current_start is not None and current_end is not None:
            telemetry_like_lines += 1
            lon = float(gps_match.group(1))
            lat = float(gps_match.group(2))
            height_match = height_re.search(line)
            rel_alt_m = float(height_match.group(1)) if height_match else float(gps_match.group(3))
            points.append(TelemetryPoint(current_start, current_end, lat, lon, rel_alt_m))
            continue

        key_values: dict[str, float] = {}
        for key, value in key_value_re.findall(line):
            normalized = key.lower().replace(" ", "_").replace("-", "_")
            if normalized.startswith("lat"):
                key_values["lat"] = float(value)
            elif normalized.startswith("lon"):
                key_values["lon"] = float(value)
            elif normalized.startswith("rel"):
                key_values["rel_alt"] = float(value)
            elif normalized.startswith("alt"):
                key_values.setdefault("abs_alt", float(value))

        if key_values and current_start is not None and current_end is not None:
            telemetry_like_lines += 1
            lat = key_values.get("lat")
            lon = key_values.get("lon")
            # An explicit relative height always wins. A bare "altitude" is metres above
            # sea level, so it is left unresolved until a takeoff elevation is known.
            abs_alt_m = None if "rel_alt" in key_values else key_values.get("abs_alt")
            rel_alt_m = abs_alt_m if abs_alt_m is not None else key_values.get("rel_alt", 0.0)
            if lat is not None and lon is not None:
                points.append(
                    TelemetryPoint(current_start, current_end, lat, lon, rel_alt_m, abs_alt_m)
                )
            elif lat is not None or lon is not None:
                partial_blocks += 1

    if len(points) < 2:
        shape = (
            "no GPS lines were found"
            if telemetry_like_lines == 0
            else f"{telemetry_like_lines} GPS lines were found but not in a recognized shape"
        )
        raise ValueError(
            "Not enough GPS telemetry was found in the SRT data "
            f"({shape}; parsed {len(points)} points from {timed_blocks} timed blocks; "
            f"{partial_blocks} blocks had a partial fix). Supported DJI formats include "
            "'GPS (lon, lat, alt)' with optional 'H 12.3m', and key/value forms such as "
            "'[latitude: 41.1] [longitude: -81.1] [rel_alt: 24.0]' or "
            "'Lat: 41.1 Lon: -81.1 Alt: 24.0'."
        )
    if partial_blocks:
        warnings.warn(
            f"Dropped {partial_blocks} SRT block(s) with a partial fix "
            "(latitude without longitude, or the reverse); "
            f"kept {len(points)} points from {timed_blocks} timed blocks.",
            stacklevel=2,
        )
    return points


def parse_srt(srt_path: Path) -> list[TelemetryPoint]:
    try:
        return parse_srt_text(srt_path.read_text(encoding="utf-8", errors="ignore"))
    except ValueError as exc:
        raise ValueError(f"{exc}: {srt_path}") from exc


def resolve_altitudes(
    points: list[TelemetryPoint], takeoff_altitude_m: float
) -> list[TelemetryPoint]:
    """Turn absolute-only altitudes into height above the launch point.

    A source reporting a single bare "altitude" reports metres above sea level, so the
    height above launch is that value minus the launch elevation. Treating it as relative
    and then adding the takeoff altitude back counts the launch elevation twice, which
    inflates the XMP RelativeAltitude tag the backend sizes ground footprints from.
    """
    if not any(point.abs_alt_m is not None for point in points):
        return points
    warnings.warn(
        "Telemetry reported only an absolute altitude; reading it as metres above sea "
        f"level and subtracting the {takeoff_altitude_m:g} m takeoff altitude to get "
        "height above launch. Use a source with an explicit rel_alt if that is wrong.",
        stacklevel=2,
    )
    return [
        point
        if point.abs_alt_m is None
        else replace(point, rel_alt_m=point.abs_alt_m - takeoff_altitude_m)
        for point in points
    ]


def _has_gps_fix(point: TelemetryPoint) -> bool:
    return abs(point.lat) > 0.001 or abs(point.lon) > 0.001


def _no_fix_error(seconds: float) -> ValueError:
    return ValueError(f"Cannot interpolate telemetry at {seconds:g}s: no GPS fix was recorded.")


def make_interpolator(
    points: list[TelemetryPoint],
) -> Callable[[float], tuple[float, float, float]]:
    """Index a recording once and return its O(log n) position lookup."""
    points = tuple(points)
    # Running maximum, so the bisect finds the first point in file order to reach a
    # time even when an SRT is out of order (parse_srt does not sort).
    starts = list(accumulate((point.start_s for point in points), max))
    # A time is inside some no-fix interval when the furthest end among those already
    # started lies beyond it, however the intervals overlap.
    no_fix = sorted(
        (point.start_s, point.end_s) for point in points if not _has_gps_fix(point)
    )
    no_fix_starts = [start for start, _ in no_fix]
    no_fix_ends = list(accumulate((end for _, end in no_fix), max))

    def position(point: TelemetryPoint, seconds: float) -> tuple[float, float, float]:
        if not _has_gps_fix(point):
            raise _no_fix_error(seconds)
        return point.lat, point.lon, point.rel_alt_m

    def lookup(seconds: float) -> tuple[float, float, float]:
        if not points:
            raise ValueError("telemetry points are required")

        started = bisect_right(no_fix_starts, seconds)
        if started and seconds < no_fix_ends[started - 1]:
            raise _no_fix_error(seconds)

        if seconds <= points[0].start_s:
            return position(points[0], seconds)

        # Past the first start, index 0 only comes back for a NaN time: use the last point.
        index = bisect_left(starts, seconds) or len(points)
        if index == len(points):
            return position(points[-1], seconds)
        previous, current = points[index - 1], points[index]
        if seconds == current.start_s:
            return position(current, seconds)
        if not _has_gps_fix(previous) or not _has_gps_fix(current):
            raise _no_fix_error(seconds)
        ratio = (seconds - previous.start_s) / (current.start_s - previous.start_s)
        lat = previous.lat + (current.lat - previous.lat) * ratio
        lon = previous.lon + (current.lon - previous.lon) * ratio
        rel_alt_m = previous.rel_alt_m + (current.rel_alt_m - previous.rel_alt_m) * ratio
        return lat, lon, rel_alt_m

    return lookup


def interpolate(points: list[TelemetryPoint], seconds: float) -> tuple[float, float, float]:
    """One-off lookup; use make_interpolator() for many times in one recording."""
    return make_interpolator(points)(seconds)
