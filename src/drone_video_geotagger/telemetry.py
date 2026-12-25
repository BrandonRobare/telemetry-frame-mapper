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
    # Height above the launch point; None when the recording did not store one.
    rel_alt_m: float | None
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


_TIME_RE = re.compile(r"(\d{2}:\d{2}:\d{2},\d+)\s+-->\s+(\d{2}:\d{2}:\d{2},\d+)")
# The third value is a satellite count, never a height. The Matrice 300 writes "0.0M" there
# instead, and is the one form that puts latitude first.
_GPS_RE = re.compile(
    r"(?:GPS|RTK)\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*"
    r"([+-]?\d+(?:\.\d+)?)\s*,\s*[+-]?\d+(?:\.\d+)?(M?)\s*\)"
)
# Height above launch, by model: "H 85.80m", "BAROMETER:1.9" or "Hb:1.9".
_HEIGHT_RE = re.compile(
    r"(?:(?:^|[\s,])H\s+|\bBAROMETER\s*:\s*|\bHb\s*:\s*)([+-]?\d+(?:\.\d+)?)"
)
# gt?itude also accepts "longtitude", DJI GO 4's own long-standing misspelling.
_KEY_VALUE_RE = re.compile(
    r"\b(lat(?:itude)?|lon(?:gt?itude)?|rel[_\s-]?alt(?:itude)?|alt(?:itude)?)\b"
    r"\s*[:=]\s*([+-]?\d+(?:\.\d+)?)",
    re.IGNORECASE,
)


def _read_telemetry_line(line: str) -> dict[str, float]:
    """The lat, lon, rel_alt and abs_alt values one subtitle line states, if any."""
    gps_match = _GPS_RE.search(line)
    if gps_match:
        first, second = float(gps_match.group(1)), float(gps_match.group(2))
        lat, lon = (first, second) if gps_match.group(3) else (second, first)
        values = {"lat": lat, "lon": lon}
        height_match = _HEIGHT_RE.search(line)
        if height_match:
            values["rel_alt"] = float(height_match.group(1))
        return values

    values = {}
    for key, value in _KEY_VALUE_RE.findall(line):
        normalized = key.lower()
        if normalized.startswith("alt"):
            values.setdefault("abs_alt", float(value))
        elif normalized.startswith("rel"):
            values["rel_alt"] = float(value)
        else:
            values[normalized[:3]] = float(value)
    # An explicit relative height always wins. A bare "altitude" is metres above sea level,
    # so it is left unresolved until a takeoff elevation is known.
    if "rel_alt" in values:
        values.pop("abs_alt", None)
    return values


def parse_srt_text(text: str) -> list[TelemetryPoint]:
    points: list[TelemetryPoint] = []
    current_start = current_end = None
    timed_blocks = 0
    telemetry_like_lines = 0
    partial_blocks = 0
    off_globe_blocks = 0

    for raw_line in text.splitlines():
        line = re.sub(r"<[^<]+?>", "", raw_line).strip()
        if not line:
            current_start = current_end = None
            continue

        time_match = _TIME_RE.search(line)
        if time_match:
            current_start = parse_srt_time(time_match.group(1))
            current_end = parse_srt_time(time_match.group(2))
            timed_blocks += 1
            continue

        values = _read_telemetry_line(line)
        if not values or current_start is None or current_end is None:
            continue
        telemetry_like_lines += 1
        lat, lon = values.get("lat"), values.get("lon")
        if lat is None or lon is None:
            if lat is not None or lon is not None:
                partial_blocks += 1
        elif abs(lat) > 90 or abs(lon) > 180:
            off_globe_blocks += 1
        else:
            abs_alt_m = values.get("abs_alt")
            rel_alt_m = values.get("rel_alt", abs_alt_m)
            points.append(
                TelemetryPoint(current_start, current_end, lat, lon, rel_alt_m, abs_alt_m)
            )

    if len(points) < 2:
        shape = (
            "no GPS lines were found"
            if telemetry_like_lines == 0
            else f"{telemetry_like_lines} GPS lines were found but not in a recognized shape"
        )
        raise ValueError(
            "Not enough GPS telemetry was found in the SRT data "
            f"({shape}; parsed {len(points)} points from {timed_blocks} timed blocks; "
            f"{partial_blocks} blocks had a partial fix; {off_globe_blocks} blocks had a "
            "position outside latitude ±90 or longitude ±180, so the two may be swapped). "
            "Supported DJI formats include 'GPS (lon, lat, satellites)' with a height as "
            "'H 12.3m' or 'BAROMETER:12.3', and key/value forms such as "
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
    if off_globe_blocks:
        warnings.warn(
            f"Dropped {off_globe_blocks} SRT block(s) with a position outside latitude ±90 "
            f"or longitude ±180; kept {len(points)} points from {timed_blocks} timed blocks.",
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
) -> Callable[[float], tuple[float, float, float | None]]:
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

    def position(point: TelemetryPoint, seconds: float) -> tuple[float, float, float | None]:
        if not _has_gps_fix(point):
            raise _no_fix_error(seconds)
        return point.lat, point.lon, point.rel_alt_m

    def lookup(seconds: float) -> tuple[float, float, float | None]:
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
        if previous.rel_alt_m is None or current.rel_alt_m is None:
            return lat, lon, None
        rel_alt_m = previous.rel_alt_m + (current.rel_alt_m - previous.rel_alt_m) * ratio
        return lat, lon, rel_alt_m

    return lookup


def interpolate(
    points: list[TelemetryPoint], seconds: float
) -> tuple[float, float, float | None]:
    """One-off lookup; use make_interpolator() for many times in one recording."""
    return make_interpolator(points)(seconds)
