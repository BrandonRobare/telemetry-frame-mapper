from __future__ import annotations

import calendar
import logging
import os
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_dji_api_key, get_upload_limits_config, load_config
from ..db.database import get_db
from ..db.models import FlightLog, FlightLogPoint, Footprint, Image
from ..db.models import Session as SessionModel
from ..response_schemas import FlightSyncResult
from ..services.flight_log_sync import (
    FlightLogClockError,
    FlightLogCSVError,
    anchor_log_timestamps,
    build_offset_preview,
    match_images_to_log,
    parse_flight_log_csv,
    parse_log_start_time,
)
from ..services.ingest_orchestrator import build_footprint, update_usable_count
from ..services.quality import flag_image
from ..services.upload_reader import read_upload_with_limit
from ._errors import unexpected_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/flight-logs", tags=["flight-logs"])

# Allowed extensions for DJI binary logs.
_DJI_EXTENSIONS = {".txt"}


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _utc_timestamp_to_naive(ts: float) -> datetime:
    """Convert a Unix epoch float to a naive UTC datetime for DB storage."""
    return datetime.fromtimestamp(ts, tz=UTC).replace(tzinfo=None)


def _naive_utc_to_timestamp(dt: datetime) -> float:
    """Convert a naive UTC datetime back to a Unix epoch float.

    Uses ``calendar.timegm`` which always interprets the input as UTC,
    avoiding the platform-dependent behaviour of ``datetime.timestamp()``
    on naive datetimes (which assumes local time).
    """
    return float(calendar.timegm(dt.timetuple())) + dt.microsecond / 1_000_000


def _absolute_timestamps(timestamps_s: list[float], start_time: datetime | None) -> list[float]:
    """Unix times for a log's timestamps, or a 422 when they cannot be placed in time."""
    try:
        return anchor_log_timestamps(timestamps_s, start_time)
    except FlightLogClockError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _header_start_time(value: str | None) -> datetime | None:
    """The start time a DJI log header records, or None when absent or unusable."""
    if not value:
        return None
    try:
        return parse_log_start_time(value)
    except FlightLogClockError:
        return None


def _refresh_footprint(img: Image, cfg, db: DBSession) -> None:
    """Replace ``img``'s footprint with one built from its current position.

    The old footprint describes a position the image no longer has, so it goes
    even when no new one can be built (no altitude, or projection failed).
    """
    db.query(Footprint).filter(Footprint.image_id == img.id).delete(
        synchronize_session="fetch"
    )
    try:
        footprint = build_footprint(img, cfg)
    except Exception:
        logger.warning("Footprint computation failed for %s", img.filename, exc_info=True)
        return
    if footprint is not None:
        db.add(footprint)


def _get_log_points_and_images(
    session_id: int,
    db: DBSession,
) -> tuple[FlightLog, list[dict], list[Image]]:
    """Shared loader for match-preview and apply-sync.

    Returns ``(log, log_points_dicts, images_with_timestamp)`` or raises 404.
    """
    log = (
        db.query(FlightLog)
        .filter(FlightLog.session_id == session_id)
        .order_by(FlightLog.uploaded_at.desc())
        .first()
    )
    if not log:
        raise HTTPException(status_code=404, detail="No flight log found for this session")

    log_points_dicts = [
        {
            "timestamp_s": _naive_utc_to_timestamp(pt.timestamp) if pt.timestamp else 0.0,
            "latitude": pt.latitude,
            "longitude": pt.longitude,
            "altitude_m": pt.altitude_m,
        }
        for pt in log.points
    ]

    images = (
        db.query(Image).filter(Image.session_id == session_id, Image.timestamp.isnot(None)).all()
    )
    return log, log_points_dicts, images


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@router.post("/upload")
async def upload_flight_log(
    file: UploadFile = File(...),
    session_id: int = Form(...),
    start_time: str | None = Form(None),
    db: DBSession = Depends(get_db),
):
    """Store a flight log's GPS track for timestamp sync.

    ``start_time`` (ISO 8601, UTC when no offset is given) anchors a log whose
    clock counts from the start of the flight and that does not record when the
    flight started. It is not used for logs that already carry absolute times.
    """
    session = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    start: datetime | None = None
    if start_time:
        try:
            start = parse_log_start_time(start_time)
        except FlightLogClockError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    limits = get_upload_limits_config()
    max_bytes = limits["flight_log_max_bytes"]
    content = await read_upload_with_limit(
        file,
        max_bytes,
        too_large_detail=f"Flight log upload exceeds {max_bytes} byte limit",
    )

    # --- sniff: DJI binary (.txt) or CSV? -----------------------------------
    ext = os.path.splitext(file.filename or "")[1].lower()
    first_bytes = content[:64].strip()

    if ext in _DJI_EXTENSIONS or (first_bytes and is_dji_binary_header(first_bytes)):
        return await _upload_dji_binary(session_id, file.filename or "", content, db, start)

    # CSV adapters use explicit vendor header contracts; do not infer coordinates.
    try:
        log_format, points = parse_flight_log_csv(content)
    except FlightLogCSVError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    if not points:
        raise HTTPException(
            status_code=422,
            detail="No data rows found in flight log CSV",
        )

    # CSV logs carry no start time of their own; only the caller can supply one.
    timestamps_s = _absolute_timestamps([p["timestamp_s"] for p in points], start)

    log = FlightLog(
        session_id=session_id,
        filename=file.filename,
        format=log_format,
        point_count=len(points),
    )
    db.add(log)
    db.flush()

    for p, timestamp_s in zip(points, timestamps_s, strict=True):
        point = FlightLogPoint(
            flight_log_id=log.id,
            timestamp=_utc_timestamp_to_naive(timestamp_s),
            latitude=p["latitude"],
            longitude=p["longitude"],
            altitude_m=p["altitude_m"],
        )
        db.add(point)

    db.commit()
    db.refresh(log)

    return {
        "id": log.id,
        "session_id": log.session_id,
        "filename": log.filename,
        "format": log.format,
        "point_count": log.point_count,
        "log_version": None,
        "aircraft_name": None,
        "encrypted": False,
    }


async def _upload_dji_binary(
    session_id: int,
    filename: str,
    content: bytes,
    db: DBSession,
    start_time: datetime | None = None,
) -> dict:
    """Parse a DJI .txt binary log and persist FlightLog + FlightLogPoint rows."""
    from ..services.dji_log_parser import (
        dji_parser_available,
        parse_dji_binary_bytes,
    )

    if not dji_parser_available():
        raise HTTPException(
            status_code=501,
            detail="DJI log parsing requires pydjirecord; install with: pip install pydjirecord",
        )

    api_key = get_dji_api_key()

    try:
        result = parse_dji_binary_bytes(content, api_key=api_key)
    except RuntimeError as exc:
        # The parser's text carries subprocess output and temp paths: log it only.
        raise unexpected_error(
            422,
            "Could not read this DJI log; logs from version 13 on are encrypted and need a "
            "DJI Developer API key (DJI_API_KEY) to decrypt",
        ) from exc

    return _persist_dji_result(session_id, filename, content, result, db, start_time)


def _persist_dji_result(
    session_id: int,
    filename: str,
    _content: bytes,
    result,
    db: DBSession,
    start_time: datetime | None = None,
) -> dict:
    # A relative OSD timeMs counts from the flight start the header records; a
    # caller's start_time only stands in when the header has none.
    timestamps_s = _absolute_timestamps(
        [frame.timestamp_ms / 1000.0 for frame in result.frames],
        _header_start_time(result.header.start_time) or start_time,
    )

    log = FlightLog(
        session_id=session_id,
        filename=filename,
        format="dji_binary",
        point_count=result.frame_count,
        log_version=result.header.version,
        aircraft_name=result.header.aircraft_name,
        aircraft_sn=result.header.aircraft_sn,
        encrypted=not result.decrypted and result.header.version >= 13,
    )
    db.add(log)
    db.flush()

    for frame, timestamp_s in zip(result.frames, timestamps_s, strict=True):
        point = FlightLogPoint(
            flight_log_id=log.id,
            timestamp=_utc_timestamp_to_naive(timestamp_s),
            latitude=frame.latitude,
            longitude=frame.longitude,
            altitude_m=frame.altitude_m,
            speed_ms=frame.speed_ms,
            heading=frame.heading,
            roll=frame.roll,
            pitch=frame.pitch,
            yaw=frame.yaw,
            gimbal_pitch=frame.gimbal_pitch,
            gimbal_roll=frame.gimbal_roll,
            gimbal_yaw=frame.gimbal_yaw,
            battery_voltage=frame.battery_voltage,
            battery_charge_pct=frame.battery_charge_pct,
            battery_temperature_c=frame.battery_temperature_c,
        )
        db.add(point)

    db.commit()
    db.refresh(log)

    return {
        "id": log.id,
        "session_id": log.session_id,
        "filename": log.filename,
        "format": log.format,
        "point_count": log.point_count,
        "log_version": log.log_version,
        "aircraft_name": log.aircraft_name,
        "encrypted": log.encrypted,
    }


def is_dji_binary_header(data: bytes) -> bool:
    """Heuristic: DJI binary logs have a version byte (1-14 or >=128) at offset 10.

    The DJI prefix layout (100 bytes, little-endian)::

        detail_offset : u64   (bytes 0-7)
        detail_length : u16   (bytes 8-9)
        version       : u8    (byte 10)
        ...
    """
    if len(data) < 16:
        return False

    try:
        version_byte = data[10]
    except IndexError:
        return False

    # Log versions 1-14 are unencrypted; 128+ are encrypted
    return 1 <= version_byte <= 14 or version_byte >= 128


@router.get("/match-preview")
def match_preview(
    session_id: int,
    offset_s: float = 0.0,
    tolerance_s: float = Query(2.0, ge=0.0),
    db: DBSession = Depends(get_db),
):
    _, log_points_dicts, images = _get_log_points_and_images(session_id, db)
    return match_images_to_log(
        images,
        log_points_dicts,
        tolerance_s=tolerance_s,
        offset_s=offset_s,
    )


@router.get("/offset-preview")
def offset_preview(
    session_id: int,
    offset_s: float = 0.0,
    tolerance_s: float = Query(2.0, ge=0.0),
    window_s: float = Query(10.0, ge=0.0, le=300.0),
    step_s: float = Query(1.0, gt=0.0, le=60.0),
    db: DBSession = Depends(get_db),
):
    _, log_points_dicts, images = _get_log_points_and_images(session_id, db)
    return build_offset_preview(
        images,
        log_points_dicts,
        tolerance_s=tolerance_s,
        center_offset_s=offset_s,
        window_s=window_s,
        step_s=step_s,
    )


@router.post("/apply", responses={200: {"model": FlightSyncResult}})
def apply_sync(
    session_id: int,
    offset_s: float = 0.0,
    tolerance_s: float = Query(2.0, ge=0.0),
    db: DBSession = Depends(get_db),
):
    _, log_points_dicts, images = _get_log_points_and_images(session_id, db)
    matches = match_images_to_log(
        images,
        log_points_dicts,
        tolerance_s=tolerance_s,
        offset_s=offset_s,
    )

    match_map = {m["image_id"]: m for m in matches}
    cfg = load_config() if match_map else None
    applied = 0
    newly_usable = 0
    for img in images:
        if img.id in match_map:
            m = match_map[img.id]
            if img.original_latitude is None and img.latitude is not None:
                img.original_latitude = img.latitude
            if img.original_longitude is None and img.longitude is not None:
                img.original_longitude = img.longitude
            if img.original_altitude_m is None and img.altitude_m is not None:
                img.original_altitude_m = img.altitude_m
            img.synced_latitude = m["latitude"]
            img.synced_longitude = m["longitude"]
            img.synced_altitude_m = m["altitude_m"]
            img.latitude = m["latitude"]
            img.longitude = m["longitude"]
            # A log without heights moves the photo but leaves it the height it came with.
            img.altitude_m = (
                img.original_altitude_m if m["altitude_m"] is None else m["altitude_m"]
            )
            img.gps_source = "flight_log"
            if (
                img.flag == "no_gps"
                and img.sharpness_score is not None
                and img.brightness_score is not None
            ):
                img.flag = flag_image(img.sharpness_score, img.brightness_score, has_gps=True)
                # A no_gps photo already allowed by hand stays usable even if blurry.
                if not img.usable and img.flag == "good":
                    img.usable = True
                    newly_usable += 1
            # Every repositioned image, not just ones whose values moved on this
            # call: re-applying a sync also repairs footprints left stale by
            # earlier syncs, which never refreshed them.
            _refresh_footprint(img, cfg, db)
            applied += 1

    if applied:
        db.flush()
        update_usable_count(db, [session_id])
    db.commit()
    return {"applied": applied, "newly_usable": newly_usable}
