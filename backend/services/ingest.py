from __future__ import annotations

import logging
import os
import re
import threading
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

import piexif
from PIL import Image

logger = logging.getLogger(__name__)


class UnreadableImageError(Exception):
    """Raised when a file cannot be opened or decoded as an image.

    The import orchestrator skips such files and records an ``image_skipped``
    session log entry instead of importing them as frames.
    """


def _rational_to_float(rational) -> float | None:
    """Convert EXIF rational to float. Handles GPS coord triplets and single rationals.

    Returns None when a denominator is zero (corrupt/degenerate EXIF) so callers
    treat the value as missing instead of crashing on a ZeroDivisionError.
    """
    try:
        if isinstance(rational, (list, tuple)) and len(rational) == 3:
            d = rational[0][0] / rational[0][1]
            m = rational[1][0] / rational[1][1]
            s = rational[2][0] / rational[2][1]
            return d + m / 60 + s / 3600
        if isinstance(rational, tuple) and len(rational) == 2:
            return rational[0] / rational[1]
    except ZeroDivisionError:
        return None
    return None


def _extract_xmp_dji(filepath: str) -> dict:
    """Read DJI XMP metadata from a JPEG file.

    Parses RelativeAltitude (AGL), FlightYawDegree, and GimbalPitchDegree
    from the raw XMP block embedded near the start of the file. DJI has emitted
    these fields both as rdf:Description attributes (with and without a
    namespace prefix) and as namespaced XML elements, so support both forms.
    Returns a dict with whichever keys were found.
    """
    try:
        with open(filepath, "rb") as f:
            data = f.read(131072)  # XMP is always in the first 128 KB
    except OSError:
        return {}
    result: dict = {}
    number = rb"([+-]?(?:\d+(?:\.\d*)?|\.\d+))"
    for key, xmp_name in (
        ("altitude_m", rb"RelativeAltitude"),
        ("yaw", rb"FlightYawDegree"),
        ("gimbal_pitch", rb"GimbalPitchDegree"),
        ("focal_length_35mm", rb"CalibratedFocalLength"),
        ("digital_zoom_ratio", rb"DigitalZoomRatio"),
    ):
        patterns = (
            rb"(?:[A-Za-z_][\w.-]*:)?" + xmp_name + rb"\s*=\s*['\"]" + number + rb"['\"]",
            rb"<\s*(?:[A-Za-z_][\w.-]*:)?" + xmp_name + rb"\s*>\s*" + number + rb"\s*<\s*/",
        )
        for pattern in patterns:
            m = re.search(pattern, data)
            if m:
                try:
                    result[key] = float(m.group(1))
                except ValueError:
                    pass
                break
    return result


def _exif_utc_offset(exif_ifd: dict) -> timezone | None:
    """The zone the camera recorded for DateTimeOriginal, if it did (EXIF 2.31)."""
    raw = exif_ifd.get(piexif.ExifIFD.OffsetTimeOriginal) or b""
    try:
        parsed = datetime.strptime(raw.decode().strip(" \x00"), "%z")
    except (AttributeError, UnicodeDecodeError, ValueError):
        return None
    return timezone(parsed.utcoffset())


def _gps_utc_offset(gps: dict, local: datetime) -> timezone | None:
    """Work the zone out from the GPS clock, which is always UTC.

    Zones are whole quarter hours. A GPS time more than a minute away from one is
    stale or wrong, so it says nothing about the zone. Frames this app geotags carry
    UTC in both clocks and come out as UTC.
    """
    try:
        day = datetime.strptime(gps[piexif.GPSIFD.GPSDateStamp].decode().strip(" \x00"), "%Y:%m:%d")
        hours, minutes, seconds = (n / d for n, d in gps[piexif.GPSIFD.GPSTimeStamp])
    except (AttributeError, KeyError, TypeError, UnicodeDecodeError, ValueError, ZeroDivisionError):
        return None
    utc = day + timedelta(hours=hours, minutes=minutes, seconds=seconds)
    difference = (local - utc).total_seconds()
    offset = round(difference / 900) * 900
    if abs(difference - offset) > 60 or not -12 * 3600 <= offset <= 14 * 3600:
        return None
    return timezone(timedelta(seconds=offset))


def _read_image(filepath: str) -> tuple[tuple[int, int], bytes | None]:
    """The pixel size and raw EXIF block, from the header alone."""
    try:
        with Image.open(filepath) as img:
            return img.size, img.info.get("exif")
    except Exception as exc:
        raise UnreadableImageError(f"cannot open image: {exc}") from exc


def _capture_time(exif: dict, name: str) -> datetime | None:
    dt_str = exif.get("Exif", {}).get(piexif.ExifIFD.DateTimeOriginal)
    if not dt_str:
        return None
    try:
        timestamp = datetime.strptime(dt_str.decode(), "%Y:%m:%d %H:%M:%S")
        # Decimal digits of a second. Without them, frames extracted at 2 fps or more
        # share timestamps and look like duplicates.
        subsec = exif["Exif"].get(piexif.ExifIFD.SubSecTimeOriginal) or b""
        subsec = subsec.strip(b" \x00")
        if subsec.isdigit():
            timestamp = timestamp.replace(microsecond=int(subsec[:6].ljust(6, b"0")))
        zone = _exif_utc_offset(exif["Exif"]) or _gps_utc_offset(exif.get("GPS", {}), timestamp)
        # Converted to UTC when the zone is known; otherwise left naive, in local time.
        return timestamp.replace(tzinfo=zone).astimezone(UTC) if zone else timestamp
    except (AttributeError, UnicodeDecodeError, ValueError):
        logger.warning("Unparseable DateTimeOriginal %r in %s", dt_str, name)
        return None


def _camera_metadata(exif: dict) -> dict:
    """Focal lengths and the camera and lens names, for whichever tags are present."""
    result: dict = {}
    zeroth = exif.get("0th", {})
    exif_ifd = exif.get("Exif", {})
    fl = exif_ifd.get(piexif.ExifIFD.FocalLength)
    if fl:
        result["focal_length_mm"] = _rational_to_float(fl)
    fl35 = exif_ifd.get(piexif.ExifIFD.FocalLengthIn35mmFilm)
    if fl35:
        result["focal_length_35mm"] = float(fl35)

    for out_key, ifd, tag in (
        ("camera_make", zeroth, piexif.ImageIFD.Make),
        ("camera_model", zeroth, piexif.ImageIFD.Model),
        ("lens_model", exif_ifd, piexif.ExifIFD.LensModel),
    ):
        raw = ifd.get(tag)
        if isinstance(raw, bytes):
            result[out_key] = raw.decode(errors="ignore").strip(" \x00") or None
        elif raw is not None:
            result[out_key] = str(raw).strip() or None
    return result


def _gps_position(gps: dict) -> dict:
    """Signed latitude and longitude, or nothing when either is missing or degenerate."""
    lat_raw = gps.get(piexif.GPSIFD.GPSLatitude)
    lon_raw = gps.get(piexif.GPSIFD.GPSLongitude)
    if not (lat_raw and lon_raw):
        return {}
    lat = _rational_to_float(lat_raw)
    lon = _rational_to_float(lon_raw)
    if lat is None or lon is None:
        return {}
    if gps.get(piexif.GPSIFD.GPSLatitudeRef, b"N") == b"S":
        lat = -lat
    if gps.get(piexif.GPSIFD.GPSLongitudeRef, b"E") == b"W":
        lon = -lon
    return {"latitude": lat, "longitude": lon, "gps_source": "exif"}


def _gps_altitude(gps: dict) -> dict:
    alt_raw = gps.get(piexif.GPSIFD.GPSAltitude)
    if not alt_raw:
        return {}
    altitude_m = _rational_to_float(alt_raw)
    if altitude_m is None:
        return {}
    if gps.get(piexif.GPSIFD.GPSAltitudeRef, 0) in (1, b"\x01"):
        altitude_m = -altitude_m
    return {"altitude_m": altitude_m}


def extract_exif(filepath: str) -> dict:
    """Extract metadata from a JPEG file.

    Returns dict with: filename, filepath, timestamp, latitude, longitude,
    altitude_m, altitude_is_msl, gps_source, yaw, gimbal_pitch, width, height, focal_length_mm,
    camera_make, camera_model, lens_model, focal_length_35mm, digital_zoom_ratio.

    ``timestamp`` is timezone-aware UTC when the zone is known, and naive local time
    when it is not. ``altitude_is_msl`` is True when the height comes only from the
    standard GPS tag, so it says nothing about the height above the ground.

    Raises UnreadableImageError when the file cannot be opened as an image.
    A readable image whose EXIF block or capture date cannot be parsed is
    still returned (without that metadata), and the problem is logged.
    """
    name = os.path.basename(filepath)
    result = {
        "filename": name,
        "filepath": os.path.abspath(filepath),
        "timestamp": None,
        "latitude": None,
        "longitude": None,
        "altitude_m": None,
        "altitude_is_msl": None,
        "gps_source": "none",
        "yaw": None,
        "gimbal_pitch": None,
        "width": None,
        "height": None,
        "focal_length_mm": None,
        "camera_make": None,
        "camera_model": None,
        "lens_model": None,
        "focal_length_35mm": None,
        "digital_zoom_ratio": None,
    }

    (result["width"], result["height"]), exif_bytes = _read_image(filepath)

    if not exif_bytes:
        return result

    try:
        exif = piexif.load(exif_bytes)
    except Exception:
        logger.warning("Unparseable EXIF block in %s; continuing without it", name, exc_info=True)
        return result

    result["timestamp"] = _capture_time(exif, name)
    result.update(_camera_metadata(exif))
    gps = exif.get("GPS", {})
    result.update(_gps_position(gps))
    result.update(_gps_altitude(gps))
    # DJI's XMP values are more precise than the EXIF ones, so they win.
    dji = _extract_xmp_dji(filepath)
    result.update(dji)
    if result["altitude_m"] is not None:
        result["altitude_is_msl"] = "altitude_m" not in dji

    return result


THUMBNAIL_PX = 480  # the longest side of a photo's small copy
_renewing = threading.Lock()


def generate_thumbnail(src_path: str, dest_path: str) -> None:
    """Save a small copy of a photo as a JPEG, in the photo's own proportions.

    This is the first step that decodes the pixel data, so a file whose header
    parses but whose data does not (for example a copy cut short) raises
    UnreadableImageError here. Failing to write the thumbnail raises the
    underlying OSError instead: that says nothing about the source image.
    """
    try:
        from backend.core.config import get_ingest_config

        quality = int(get_ingest_config().get("thumbnail_jpeg_quality", 75))
    except Exception as exc:  # noqa: BLE001 - logged  # pragma: no cover
        logger.warning("Ignoring the thumbnail quality setting: %s", exc)
        quality = 75
    os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
    try:
        img = Image.open(src_path)
    except Exception as exc:
        raise UnreadableImageError(f"cannot open image: {exc}") from exc
    with img:
        try:
            img.thumbnail((THUMBNAIL_PX, THUMBNAIL_PX), Image.LANCZOS)
            img.load()  # a photo that is already small has not been decoded yet
        except Exception as exc:
            raise UnreadableImageError(f"image data does not decode: {exc}") from exc
        # An older copy may be on its way to the browser: swap it for a complete one.
        img.save(f"{dest_path}.part", "JPEG", quality=quality)
        os.replace(f"{dest_path}.part", dest_path)


def _longest_side(path: Path) -> int:
    with Image.open(path) as img:
        return max(img.size)


def renew_thumbnail(thumb: Path, original: Path) -> None:
    """Earlier versions made smaller copies: replace this one, if the photo is still there."""
    try:
        if _longest_side(thumb) >= THUMBNAIL_PX:
            return
        if not original.is_absolute() or original.is_symlink() or not original.is_file():
            return
        with _renewing:  # a page asks for many at once, and a photo takes a lot of memory
            if _longest_side(thumb) < min(THUMBNAIL_PX, _longest_side(original)):
                generate_thumbnail(str(original), str(thumb))
    except Exception:  # noqa: BLE001 - the old copy is still good enough to show
        logger.warning("Could not renew the small copy %s", thumb.name, exc_info=True)
