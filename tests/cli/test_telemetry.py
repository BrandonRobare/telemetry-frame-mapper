from __future__ import annotations

import argparse
import io
import random
from pathlib import Path

import pytest

from drone_video_geotagger import cli, telemetry
from drone_video_geotagger.cli import warn_gps_lock
from drone_video_geotagger.frames import build_frame_tags
from drone_video_geotagger.telemetry import (
    TelemetryPoint,
    interpolate,
    make_interpolator,
    parse_srt_text,
    parse_srt_time,
    resolve_altitudes,
)

SRT_TEXT = """
1
00:00:00,000 --> 00:00:01,000
F/2.8, SS 1000, ISO 100, GPS (-81.1000, 41.1000, 24), D 10.0m, H 100.00m

2
00:00:01,000 --> 00:00:02,000
F/2.8, SS 1000, ISO 100, GPS (-81.0000, 41.2000, 24), D 11.0m, H 102.00m
"""


def _force_locale_codec(monkeypatch: pytest.MonkeyPatch, codec: str) -> None:
    """Decode encoding-less reads with `codec`, the way a non-UTF-8 locale box does."""
    real_read_text = Path.read_text

    def read_text(self: Path, encoding: str | None = None, *args: object, **kwargs: object) -> str:
        return real_read_text(self, encoding or codec, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", read_text)


def test_parse_srt_decodes_utf8_not_the_locale_codec(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A UTF-8 SRT must survive a cp1252 locale (#677).

    ``errors="ignore"`` turns the codec mismatch into silent character loss instead
    of a crash, so the only thing that shows it is the text the parser is handed.
    """
    srt_text = f"[Übung 日本語 Ёлка]{SRT_TEXT}"
    srt_path = tmp_path / "flight.SRT"
    srt_path.write_bytes(srt_text.encode())
    _force_locale_codec(monkeypatch, "cp1252")
    monkeypatch.setattr(telemetry, "parse_srt_text", lambda text: [text])

    assert telemetry.parse_srt(srt_path) == [srt_text]


def test_parse_srt_time() -> None:
    assert parse_srt_time("00:01:02,125") == pytest.approx(62.125)


def test_parse_srt_time_rejects_malformed_timecode() -> None:
    with pytest.raises(ValueError, match="Unrecognized SRT timecode: '12.34.56'"):
        parse_srt_time("12.34.56")


def test_parse_srt_text_reads_gps_and_height() -> None:
    points = parse_srt_text(SRT_TEXT)

    assert len(points) == 2
    assert points[0].start_s == 0
    assert points[0].end_s == 1
    assert points[0].lat == 41.1
    assert points[0].lon == -81.1
    assert points[0].rel_alt_m == 100
    assert points[1].lat == 41.2
    assert points[1].lon == -81.0
    assert points[1].rel_alt_m == 102


def test_parse_srt_text_reads_key_value_dji_format() -> None:
    points = parse_srt_text(
        """
1
00:00:00,000 --> 00:00:01,000
[latitude: 41.1000] [longitude: -81.1000] [rel_alt: 100.0]

2
00:00:01,000 --> 00:00:02,000
Lat: 41.2000 Lon: -81.0000 Alt: 102.0
"""
    )

    assert len(points) == 2
    assert points[0].lat == 41.1
    assert points[0].lon == -81.1
    assert points[0].rel_alt_m == 100
    assert points[1].lat == 41.2
    assert points[1].lon == -81.0
    assert points[1].rel_alt_m == 102


def test_interpolate_between_srt_points() -> None:
    points = parse_srt_text(SRT_TEXT)

    lat, lon, rel_alt = interpolate(points, 0.5)

    assert lat == pytest.approx(41.15)
    assert lon == pytest.approx(-81.05)
    assert rel_alt == pytest.approx(101)


def test_parse_srt_text_preserves_leading_no_fix_for_cli_warning() -> None:
    points = parse_srt_text(
        """
1
00:00:00,000 --> 00:00:01,000
GPS (0.000000, 0.000000, 0)

2
00:00:01,000 --> 00:00:02,000
GPS (0.000000, 0.000000, 0)

3
00:00:02,000 --> 00:00:03,000
GPS (-81.1000, 41.1000, 100)

4
00:00:03,000 --> 00:00:04,000
GPS (-81.0000, 41.2000, 102)
"""
    )
    stream = io.StringIO()

    warn_gps_lock(points, stream=stream)

    assert [(point.start_s, point.lat, point.lon) for point in points[:2]] == [
        (0.0, 0.0, 0.0),
        (1.0, 0.0, 0.0),
    ]
    assert "WARNING:" in stream.getvalue()
    assert "(0, 0)" in stream.getvalue()


def test_interpolate_rejects_leading_no_fix_window_parsed_from_srt() -> None:
    points = parse_srt_text(
        """
1
00:00:00,000 --> 00:00:01,000
GPS (0.000000, 0.000000, 0)

2
00:00:01,000 --> 00:00:02,000
GPS (-81.1000, 41.1000, 100)

3
00:00:02,000 --> 00:00:03,000
GPS (-81.0000, 41.2000, 102)
"""
    )

    with pytest.raises(ValueError, match="no GPS fix"):
        interpolate(points, 0.5)


def test_interpolate_rejects_mid_flight_no_fix_window_parsed_from_srt() -> None:
    points = parse_srt_text(
        """
1
00:00:00,000 --> 00:00:01,000
GPS (-81.2000, 41.0000, 98)

2
00:00:01,000 --> 00:00:02,000
GPS (0.000000, 0.000000, 0)

3
00:00:02,000 --> 00:00:03,000
GPS (-81.0000, 41.2000, 102)
"""
    )

    with pytest.raises(ValueError, match="no GPS fix"):
        interpolate(points, 1.5)


def test_cli_run_reports_parser_warning_before_rejecting_no_fix_frame(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    srt = tmp_path / "flight.srt"
    srt.write_text(
        """1
00:00:00,000 --> 00:00:01,000
GPS (0.000000, 0.000000, 0)

2
00:00:01,000 --> 00:00:02,000
GPS (-81.1000, 41.1000, 100)

3
00:00:02,000 --> 00:00:03,000
GPS (-81.0000, 41.2000, 102)
"""
    )
    frame = tmp_path / "frame_00001.jpg"
    frame.touch()
    monkeypatch.setattr(cli, "collect_frames", lambda _: [(frame, 1)])
    monkeypatch.setattr(cli, "infer_frame_rate", lambda *_, **__: 1.0)
    monkeypatch.setattr(cli, "probe_video", lambda *_: "")

    args = argparse.Namespace(
        video=tmp_path / "flight.mp4",
        frames=tmp_path,
        takeoff_altitude=10.0,
        output=tmp_path / "out",
        srt=srt,
        frame_rate=None,
        start_number=1,
        ffmpeg="ffmpeg",
        exiftool="exiftool",
        in_place=False,
    )

    with pytest.raises(ValueError, match="no GPS fix"):
        cli.run(args)

    assert "WARNING:" in capsys.readouterr().err


def test_parse_srt_text_rejects_missing_gps() -> None:
    with pytest.raises(ValueError, match="Supported DJI formats"):
        parse_srt_text("1\n00:00:00,000 --> 00:00:01,000\nno gps")


def test_parse_srt_text_accepts_dji_longtitude_misspelling() -> None:
    points = parse_srt_text(
        """
1
00:00:00,000 --> 00:00:01,000
[latitude : 41.150900] [longtitude : -81.338200] [altitude: 449.900]

2
00:00:01,000 --> 00:00:02,000
[latitude : 41.151000] [longtitude : -81.338300] [altitude: 450.900]
"""
    )

    assert len(points) == 2
    assert points[0].lat == 41.1509
    assert points[0].lon == -81.3382
    assert points[0].rel_alt_m == 449.9
    assert points[1].lon == -81.3383


def test_bare_altitude_is_absolute_and_does_not_double_count_takeoff(tmp_path: Path) -> None:
    """A lone "altitude" field is metres above sea level, not height above launch (#675).

    449.9 m MSL from a 334 m launch pad is 115.9 m above launch. Read as relative it wrote
    RelativeAltitude=+449.900 and GPSAltitude=783.900 for the same frame, and that XMP tag
    is what the backend sizes ground footprints from.
    """
    points = parse_srt_text(
        """
1
00:00:00,000 --> 00:00:01,000
[latitude : 41.1509] [longitude : -81.3382] [altitude: 449.900]

2
00:00:01,000 --> 00:00:02,000
[latitude : 41.1510] [longitude : -81.3383] [altitude: 449.900]
"""
    )

    assert points[0].abs_alt_m == 449.9

    with pytest.warns(UserWarning, match="only an absolute altitude"):
        tags = build_frame_tags(
            frames=[(Path("frames/frame_00001.jpg"), 1)],
            telemetry=points,
            output_dir=tmp_path,
            frame_rate=1,
            takeoff_altitude_m=334.0,
            video_start=None,
        )

    assert tags[0].rel_alt_m == pytest.approx(115.9)
    assert tags[0].abs_alt_m == pytest.approx(449.9)


def test_explicit_relative_altitude_is_never_reinterpreted() -> None:
    """rel_alt wins over a bare altitude on the same line, and is left alone (#675)."""
    points = parse_srt_text(
        """
1
00:00:00,000 --> 00:00:01,000
[latitude: 41.1000] [longitude: -81.1000] [rel_alt: 100.0] [altitude: 434.0]

2
00:00:01,000 --> 00:00:02,000
[latitude: 41.2000] [longitude: -81.2000] [rel_alt: 102.0] [altitude: 436.0]
"""
    )

    assert [point.rel_alt_m for point in points] == [100.0, 102.0]
    assert [point.abs_alt_m for point in points] == [None, None]
    assert resolve_altitudes(points, 334.0) == points


def test_parse_srt_text_warns_about_blocks_with_a_partial_fix() -> None:
    with pytest.warns(UserWarning, match="1 SRT block"):
        points = parse_srt_text(
            """
1
00:00:00,000 --> 00:00:01,000
[latitude: 41.1000] [longitude: -81.1000] [rel_alt: 100.0]

2
00:00:01,000 --> 00:00:02,000
[latitude: 41.2000] [rel_alt: 102.0]

3
00:00:02,000 --> 00:00:03,000
[latitude: 41.3000] [longitude: -81.3000] [rel_alt: 104.0]
"""
        )

    assert [point.lat for point in points] == [41.1, 41.3]


def test_parse_srt_text_error_distinguishes_unrecognized_gps_shape() -> None:
    with pytest.raises(ValueError, match="not in a recognized shape.*Supported DJI formats"):
        parse_srt_text(
            """
1
00:00:00,000 --> 00:00:01,000
[latitude: 41.1000] [rel_alt: 100.0]

2
00:00:01,000 --> 00:00:02,000
[latitude: 41.2000] [rel_alt: 102.0]
"""
        )


def test_parse_srt_text_error_reports_no_gps_lines_found() -> None:
    with pytest.raises(ValueError, match="no GPS lines were found.*Supported DJI formats"):
        parse_srt_text("1\n00:00:00,000 --> 00:00:01,000\nno gps")


def _linear_interpolate(
    points: list[TelemetryPoint], seconds: float
) -> tuple[float, float, float]:
    """The original full-scan lookup, frozen as the reference for the indexed one (#976)."""

    def has_fix(point: TelemetryPoint) -> bool:
        return abs(point.lat) > 0.001 or abs(point.lon) > 0.001

    def position(point: TelemetryPoint) -> tuple[float, float, float]:
        if not has_fix(point):
            raise no_fix
        return point.lat, point.lon, point.rel_alt_m

    no_fix = ValueError(f"Cannot interpolate telemetry at {seconds:g}s: no GPS fix was recorded.")
    if not points:
        raise ValueError("telemetry points are required")
    for point in points:
        if point.start_s <= seconds < point.end_s and not has_fix(point):
            raise no_fix
    if seconds <= points[0].start_s:
        return position(points[0])
    for previous, current in zip(points, points[1:], strict=False):
        if seconds == current.start_s:
            return position(current)
        if previous.start_s < seconds < current.start_s:
            if not has_fix(previous) or not has_fix(current):
                raise no_fix
            span = current.start_s - previous.start_s
            if span <= 0:
                return position(previous)
            ratio = (seconds - previous.start_s) / span
            return (
                previous.lat + (current.lat - previous.lat) * ratio,
                previous.lon + (current.lon - previous.lon) * ratio,
                previous.rel_alt_m + (current.rel_alt_m - previous.rel_alt_m) * ratio,
            )
    return position(points[-1])


def _outcome(lookup, *args) -> str:
    """repr, so results must match to the last bit (and the sign of zero)."""
    try:
        return repr(lookup(*args))
    except ValueError as exc:
        return f"{type(exc).__name__}: {exc}"


def _random_recording(rng: random.Random, ordered: bool) -> list[TelemetryPoint]:
    points = []
    for _ in range(rng.choice([1, 2, 3, rng.randint(4, 30)])):
        # A coarse time grid forces duplicate starts, shared boundaries, gaps and overlaps.
        start = rng.randint(0, 40) / 4
        end = start + rng.choice([-0.25, 0.0, 0.25, 0.5, 1.0, 5.0])
        if rng.random() < 0.25:
            lat = lon = 0.0
        else:
            lat, lon = rng.uniform(-2, 2), rng.uniform(-2, 2)
        points.append(TelemetryPoint(start, end, lat, lon, rng.uniform(-5, 120)))
    # parse_srt keeps file order, so an out-of-order SRT reaches the lookup unsorted.
    return sorted(points, key=lambda point: point.start_s) if ordered else points


@pytest.mark.parametrize("ordered", [True, False])
def test_indexed_lookup_matches_the_linear_scan_exactly(ordered: bool) -> None:
    rng = random.Random(976)
    seen_errors = seen_results = 0
    for case in range(1500):
        points = _random_recording(rng, ordered)
        lookup = make_interpolator(points)
        edges = [edge for point in points for edge in (point.start_s, point.end_s)]
        queries = edges + [edge + nudge for edge in edges for nudge in (-1e-9, 1e-9)]
        queries += [rng.uniform(-3, 18) for _ in range(20)]
        queries += [-1.0, 100.0, float("inf"), float("-inf"), float("nan")]
        for seconds in queries:
            expected = _outcome(_linear_interpolate, points, seconds)
            assert _outcome(lookup, seconds) == expected, (case, seconds, points)
            seen_errors += expected.startswith("ValueError")
            seen_results += not expected.startswith("ValueError")
    assert seen_errors > 1000 and seen_results > 1000


def test_lookup_requires_points_only_when_queried() -> None:
    lookup = make_interpolator([])

    assert _outcome(lookup, 0.0) == _outcome(_linear_interpolate, [], 0.0)
    assert _outcome(interpolate, [], 0.0) == _outcome(_linear_interpolate, [], 0.0)


def _srt(*lines: str) -> str:
    return "\n\n".join(
        f"{i + 1}\n00:00:0{i},000 --> 00:00:0{i + 1},000\n{line}" for i, line in enumerate(lines)
    )


# Line shapes from real recordings in the DJI_SRT_Parser samples (MIT); coordinates replaced.
@pytest.mark.parametrize(
    ("line", "expected"),
    [
        # Mavic Pro: the third GPS value is the satellite count.
        ("GPS(-81.1000,41.1000,16) BAROMETER:1.9", 1.9),
        ("GPS(-81.1000,41.1000,18) BAROMETER:-1.7", -1.7),
        # Older DJI
        ("GPS(-81.1000,41.1000,16) Hb:1.9 Hs:1.9", 1.9),
        # Mavic Mini, Phantom 4 Pro
        ("F/2.8, SS 30.15, GPS (-81.1000, 41.1000, 17), D 221.21m, H 200.70m, H.S n/a", 200.7),
        # Phantom 4 RTK, with and without the RTK prefix
        ("GPS (-81.1, 41.1, 15), HOME (-81.1, 41.1, -57.98m), D 698.70m, H 85.80m, H.S 1m/s", 85.8),
        ("RTK (-81.1000, 41.1000, 15), D 1.00m, H 85.80m", 85.8),
        # Matrice 300: latitude first, marked by the capital M
        ("GPS(41.1000,-81.1000,0.0M) BAROMETER:87.9M", 87.9),
        ("GPS(-81.1000,41.1000,16) H 10.0m", 10.0),
    ],
)
def test_height_comes_from_the_height_field_not_the_satellite_count(
    line: str, expected: float
) -> None:
    points = parse_srt_text(_srt(line, line))

    assert (points[0].lat, points[0].lon) == (41.1, -81.1)
    assert points[0].rel_alt_m == expected


@pytest.mark.parametrize(
    "line",
    [
        "GPS (-81.1000, 41.1000, 17)",
        "GPS (-81.1000, 41.1000, 17), D n/a, H n/a",
        "[iso : 100] [latitude : 41.1000] [longtitude : -81.1000]",  # Mavic 2 Pro, 2019
    ],
)
def test_a_missing_height_stays_unknown_instead_of_zero(line: str, tmp_path: Path) -> None:
    points = parse_srt_text(_srt(line, line))

    assert [point.rel_alt_m for point in points] == [None, None]
    with pytest.warns(UserWarning, match="2 of 2 frames.*no height"):
        tags = build_frame_tags(
            frames=[(Path("frame_1.jpg"), 1), (Path("frame_2.jpg"), 2)],
            telemetry=points,
            output_dir=tmp_path,
            frame_rate=2,
            takeoff_altitude_m=334.0,
            video_start=None,
        )
    assert [(tag.lat, tag.rel_alt_m, tag.abs_alt_m) for tag in tags] == [(41.1, None, None)] * 2


def test_height_is_not_interpolated_from_a_point_without_one() -> None:
    points = [
        TelemetryPoint(0, 1, 41.0, -81.0, 10.0),
        TelemetryPoint(1, 2, 41.2, -81.0, None),
    ]

    assert interpolate(points, 0.0)[2] == 10.0
    assert interpolate(points, 0.5) == (pytest.approx(41.1), -81.0, None)


def test_positions_outside_the_globe_are_dropped_with_a_warning() -> None:
    good = "[latitude: 41.1] [longitude: -81.1] [rel_alt: 10.0]"
    with pytest.warns(UserWarning, match="1 SRT block.*outside"):
        points = parse_srt_text(_srt(good, "[latitude: 116.4] [longitude: 39.9]", good))

    assert [point.lat for point in points] == [41.1, 41.1]


def test_swapped_coordinates_are_refused_with_the_reason() -> None:
    line = "GPS(39.9000,116.4000,69.8) BAROMETER(91.2)"
    with pytest.raises(ValueError, match="2 blocks.*outside.*may be swapped"):
        parse_srt_text(_srt(line, line))
