from __future__ import annotations

import logging
from collections import Counter

from shapely import wkt
from shapely.ops import unary_union
from sqlalchemy.orm import Session as DBSession

from backend.db.models import Footprint, Image, Session
from backend.services.quality import BRIGHT_THRESHOLD, DARK_THRESHOLD, _ingest_thresholds
from backend.services.reconstruction.colmap import photos_of_another_size
from backend.services.reconstruction.georef import mixed_heights_warning
from drone_video_geotagger.gps_quality import GpsSample, assess_gps_lock

logger = logging.getLogger(__name__)

_DUPLICATE_TIMESTAMP_EPSILON_S = 0.001
_COVERAGE_MIN_FOOTPRINTS = 3
_COVERAGE_MIN_OVERLAP_RATIO = 0.15
_LOW_OVERLAP = "Low estimated overlap; add more overlapping flight lines or reduce frame spacing"
_MIXED_SIZES = "Photos have different sizes; a run uses only one of them"
_TIMESTAMP_GAP_MULTIPLIER = 3.0
_TIMESTAMP_GAP_MIN_SECONDS = 2.0
_LIGHTING_MIN_SAMPLES = 5
_LIGHTING_P10_P90_SPREAD_THRESHOLD = 60.0

# Each finding carries the verdict it leads to, worst first. "yes" findings are worth
# knowing but common in flights that turn out well, so they do not lower the verdict.
_VERDICTS = ("no", "caution", "yes")
_ACTIONS = {
    "no": "Make at least 3 good frames usable before reconstructing",
    "caution": "Review the reasons, then use Quick reconstruction if the frames look acceptable",
    "yes": "Start reconstruction",
}

def _pct(part: int, total: int) -> float:
    if total <= 0:
        return 0.0
    return round((part / total) * 100.0, 1)


def _histogram(values: list[float], bins: list[float]) -> list[dict]:
    if not bins or len(bins) < 2:
        return []
    counts = [0 for _ in range(len(bins) - 1)]
    for value in values:
        for index in range(len(bins) - 1):
            lower = bins[index]
            upper = bins[index + 1]
            if lower <= value < upper or (index == len(bins) - 2 and value == upper):
                counts[index] += 1
                break
    return [
        {"min": bins[index], "max": bins[index + 1], "count": counts[index]}
        for index in range(len(counts))
    ]


def _percentile(sorted_values: list[float], percentile: float) -> float:
    """Return the nearest-rank percentile for a non-empty sorted list."""
    index = round((len(sorted_values) - 1) * percentile)
    return sorted_values[index]


def _timestamp_quality(images: list[Image]) -> dict:
    timestamps = [img.timestamp for img in images if img.timestamp is not None]
    seconds = sorted(ts.timestamp() for ts in timestamps)
    duplicate_groups = 0
    duplicate_frames = 0
    if seconds:
        current_count = 1
        previous = seconds[0]
        for value in seconds[1:]:
            if abs(value - previous) <= _DUPLICATE_TIMESTAMP_EPSILON_S:
                current_count += 1
            else:
                if current_count > 1:
                    duplicate_groups += 1
                    duplicate_frames += current_count
                current_count = 1
            previous = value
        if current_count > 1:
            duplicate_groups += 1
            duplicate_frames += current_count

    intervals = [round(seconds[i] - seconds[i - 1], 3) for i in range(1, len(seconds))]
    positive_intervals = [gap for gap in intervals if gap > _DUPLICATE_TIMESTAMP_EPSILON_S]
    typical_gap = min(positive_intervals) if positive_intervals else None
    gap_threshold = None
    gaps = []
    if typical_gap is not None:
        gap_threshold = max(_TIMESTAMP_GAP_MIN_SECONDS, typical_gap * _TIMESTAMP_GAP_MULTIPLIER)
        gaps = [gap for gap in positive_intervals if gap > gap_threshold]

    return {
        "missing": len(images) - len(timestamps),
        "completeness_pct": _pct(len(timestamps), len(images)),
        "duplicate_groups": duplicate_groups,
        "duplicate_frames": duplicate_frames,
        "gap_count": len(gaps),
        "max_gap_s": round(max(gaps), 3) if gaps else 0.0,
        "typical_gap_s": round(typical_gap, 3) if typical_gap is not None else None,
        "gap_threshold_s": round(gap_threshold, 3) if gap_threshold is not None else None,
    }


def _gps_quality(images: list[Image]) -> dict:
    complete = [
        img for img in images
        if img.latitude is not None and img.longitude is not None
    ]
    return {
        "missing": len(images) - len(complete),
        "completeness_pct": _pct(len(complete), len(images)),
    }


def _gps_lock_quality(images: list[Image]) -> dict:
    """Run GPS-lock heuristics over the per-image coordinates (in id order)."""
    samples = []
    for img in images:
        if img.latitude is None or img.longitude is None:
            continue
        t_s = img.timestamp.timestamp() if img.timestamp is not None else None
        samples.append(GpsSample(lat=float(img.latitude), lon=float(img.longitude), t_s=t_s))

    report = assess_gps_lock(samples)
    return {
        "sample_count": report.sample_count,
        "near_zero_count": report.near_zero_count,
        "longest_frozen_run": report.longest_frozen_run,
        "jump_count": report.jump_count,
        "max_speed_ms": (
            round(report.max_speed_ms, 1) if report.max_speed_ms is not None else None
        ),
        "warnings": list(report.warnings),
    }


def _image_quality(images: list[Image]) -> dict:
    blur_threshold, dark_threshold, bright_threshold = _ingest_thresholds()
    sharpness_values = [
        float(img.sharpness_score) for img in images if img.sharpness_score is not None
    ]
    brightness_values = [
        float(img.brightness_score) for img in images if img.brightness_score is not None
    ]
    flag_counts = Counter(img.flag or "unknown" for img in images)
    blurry = sum(1 for value in sharpness_values if value < blur_threshold)
    dark = sum(1 for value in brightness_values if value < dark_threshold)
    bright = sum(1 for value in brightness_values if value > bright_threshold)
    sorted_brightness = sorted(brightness_values)
    lighting = {
        "sample_count": len(sorted_brightness),
        "p10_p90_spread": None,
        "threshold": _LIGHTING_P10_P90_SPREAD_THRESHOLD,
        "inconsistent": False,
    }
    if len(sorted_brightness) >= _LIGHTING_MIN_SAMPLES:
        p10 = _percentile(sorted_brightness, 0.10)
        p90 = _percentile(sorted_brightness, 0.90)
        spread = round(p90 - p10, 1)
        lighting.update({
            "p10_p90_spread": spread,
            "inconsistent": spread >= _LIGHTING_P10_P90_SPREAD_THRESHOLD,
        })
    return {
        "blur_threshold": blur_threshold,
        "dark_threshold": dark_threshold,
        "bright_threshold": bright_threshold,
        "blur_count": blurry,
        "dark_count": dark,
        "bright_count": bright,
        "blur_pct": _pct(blurry, len(images)),
        "dark_pct": _pct(dark, len(images)),
        "bright_pct": _pct(bright, len(images)),
        "flag_counts": dict(flag_counts),
        "sharpness_histogram": _histogram(
            sharpness_values, [0, 25, 50, 100, 200, 500, 1000, 5000]
        ),
        "brightness_histogram": _histogram(
            brightness_values, [0, DARK_THRESHOLD, 85, 128, 170, BRIGHT_THRESHOLD, 255]
        ),
        "lighting": lighting,
    }


def _coverage_quality(db: DBSession, images: list[Image]) -> dict:
    image_ids = [img.id for img in images]
    footprints = []
    if image_ids:
        footprints = db.query(Footprint).filter(Footprint.image_id.in_(image_ids)).all()

    geometries = []
    for footprint in footprints:
        if not footprint.geom_wkt:
            continue
        try:
            geom = wkt.loads(footprint.geom_wkt)
        except Exception:
            logger.warning("Skipping unreadable footprint %s", footprint.id, exc_info=True)
            continue
        if not geom.is_empty and geom.area > 0:
            geometries.append(geom)

    footprint_count = len(geometries)
    area_sum = sum(geom.area for geom in geometries)
    union_area = unary_union(geometries).area if geometries else 0.0
    overlap_area = max(0.0, area_sum - union_area)
    overlap_ratio = (overlap_area / area_sum) if area_sum > 0 else None
    warnings = []
    if footprint_count < min(_COVERAGE_MIN_FOOTPRINTS, len(images)):
        warnings.append("Not enough footprints to estimate overlap or coverage")
    elif overlap_ratio is not None and overlap_ratio < _COVERAGE_MIN_OVERLAP_RATIO:
        warnings.append(_LOW_OVERLAP)

    footprint_pct = _pct(footprint_count, len(images))
    if images and footprint_pct < 80:
        warnings.append("Coverage estimate is incomplete because many frames lack footprints")

    return {
        "footprint_count": footprint_count,
        "footprint_coverage_pct": footprint_pct,
        "estimated_overlap_pct": (
            round(overlap_ratio * 100.0, 1) if overlap_ratio is not None else None
        ),
        "union_area": round(union_area, 3),
        "summed_footprint_area": round(area_sum, 3),
        "warnings": warnings,
    }


def _location_findings(usable: int, gps: dict, gps_lock: dict) -> list[tuple[str, str]]:
    """Findings for too few frames and for weak GPS."""
    findings = []
    if usable < 3:
        findings.append(("no", "At least 3 usable frames are recommended before reconstruction"))
    if gps["completeness_pct"] < 90:
        findings.append((
            "caution",
            "GPS completeness is low; sync a flight log or remove frames without coordinates",
        ))
    elif gps["missing"]:
        findings.append(("yes", "Some usable frames are missing GPS coordinates"))
    findings.extend(("caution", warning) for warning in gps_lock["warnings"])
    return findings


def _timestamp_findings(timestamps: dict) -> list[tuple[str, str]]:
    findings = []
    if timestamps["completeness_pct"] < 90:
        findings.append(
            ("yes", "Timestamp completeness is low; inspect EXIF or flight log alignment")
        )
    elif timestamps["missing"]:
        findings.append(("yes", "Some usable frames are missing timestamps"))
    if timestamps["duplicate_frames"]:
        findings.append(("yes", "Duplicate timestamps found; check for duplicate frames"))
    if timestamps["gap_count"]:
        findings.append(
            ("yes", "Timestamp gaps found; verify continuous coverage across the flight")
        )
    return findings


def _image_findings(quality: dict, coverage: dict) -> list[tuple[str, str]]:
    """Findings for blur, exposure, lighting and coverage."""
    findings = []
    if quality["blur_pct"] >= 20:
        findings.append(("caution", "Many frames are below the blur threshold"))
    if quality["dark_pct"] + quality["bright_pct"] >= 20:
        findings.append(
            ("caution", "Exposure issues detected in a significant share of frames")
        )
    if quality["lighting"]["inconsistent"]:
        findings.append((
            "yes",
            "Lighting varies substantially across the flight; shadows or changing exposure may "
            "hurt reconstruction consistency",
        ))
    findings.extend(
        ("caution" if warning == _LOW_OVERLAP else "yes", warning)
        for warning in coverage["warnings"]
    )
    return findings


def build_preflight_quality_report(session_id: int, db: DBSession) -> dict:
    session = db.query(Session).filter(Session.id == session_id).first()
    if not session:
        raise ValueError("Session not found")

    images = db.query(Image).filter(Image.session_id == session_id).order_by(Image.id).all()
    total = len(images)
    usable_images = [img for img in images if img.usable]
    gps = _gps_quality(usable_images)
    gps_lock = _gps_lock_quality(usable_images)
    timestamps = _timestamp_quality(usable_images)
    quality = _image_quality(usable_images)
    coverage = _coverage_quality(db, usable_images)

    # The worst finding decides, and comes first in the list.
    findings = sorted(
        _location_findings(len(usable_images), gps, gps_lock)
        + ([("caution", mixed)] if (mixed := mixed_heights_warning(usable_images)) else [])
        + ([("caution", _MIXED_SIZES)] if photos_of_another_size(usable_images)[0] else [])
        + _timestamp_findings(timestamps)
        + _image_findings(quality, coverage),
        key=lambda finding: _VERDICTS.index(finding[0]),
    )
    safe = findings[0][0] if findings else "yes"

    return {
        "session_id": session_id,
        "total_frames": total,
        "usable_frames": len(usable_images),
        "gps": gps,
        "gps_lock": gps_lock,
        "timestamps": timestamps,
        "quality": quality,
        "coverage": coverage,
        "warnings": [warning for _, warning in findings],
        "safe_to_reconstruct": safe,
        "recommended_action": _ACTIONS[safe],
    }


def build_quick_report(session_id: int, db: DBSession) -> dict:
    """The preflight report, for the compact post-landing QA card."""
    return build_preflight_quality_report(session_id, db)
