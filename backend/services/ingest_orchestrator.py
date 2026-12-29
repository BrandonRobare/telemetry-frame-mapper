from __future__ import annotations

import logging
import os
import threading
from collections import Counter
from hashlib import sha256
from pathlib import Path

from sqlalchemy import func
from sqlalchemy.orm import Session as DBSession

from ..core.paths import confine_path
from ..db.models import Footprint, Image, SessionLogEntry
from ..db.models import Session as SessionModel
from .geometry import compute_footprint
from .ingest import UnreadableImageError, extract_exif, generate_thumbnail
from .quality import flag_image, read_grayscale, score_brightness, score_sharpness
from .storage_summary_cache import invalidate_storage_summary_cache

logger = logging.getLogger(__name__)

# Flag of a frame whose quality scoring did not complete. Such a frame is kept
# for review but is never usable: no measured score backs a 'good' verdict.
UNSCORED_FLAG = "unscored"

_progress: dict[int, dict] = {}
_progress_lock = threading.Lock()


def get_progress(session_id: int) -> dict:
    with _progress_lock:
        return dict(
            _progress.get(
                session_id, {"processed": 0, "total": 0, "skipped": 0, "status": "unknown"}
            )
        )


def update_usable_count(db: DBSession, session_ids) -> None:
    """Set usable_count from the image rows. *session_ids* is a list or a subquery."""
    usable = (
        db.query(func.count(Image.id))
        .filter(Image.session_id == SessionModel.id, Image.usable.is_(True))
        .correlate(SessionModel)
        .scalar_subquery()
    )
    db.query(SessionModel).filter(SessionModel.id.in_(session_ids)).update(
        {"usable_count": usable}, synchronize_session=False
    )


def _record_failed_import(db: DBSession, session_id: int, reason: str) -> None:
    """Store what an unfinished import did save, and say in the session log that it failed."""
    imported = db.query(Image).filter(Image.session_id == session_id).count()
    db.query(SessionModel).filter(SessionModel.id == session_id).update(
        {"photo_count": imported}, synchronize_session=False
    )
    update_usable_count(db, [session_id])
    message = f"{reason}. Photos imported: {imported}."
    db.add(SessionLogEntry(
        session_id=session_id,
        event_type="import_error",
        photo_count=imported,
        message=message,
    ))
    db.commit()


def fail_interrupted_imports(db_factory) -> int:
    """Mark imports a previous shutdown cut short (startup only). Returns how many.

    photo_count stays 0 until an import ends, and every ending writes a log entry,
    so a session with neither never finished.
    """
    db: DBSession = db_factory()
    try:
        ended = db.query(SessionLogEntry.session_id).filter(
            SessionLogEntry.session_id.is_not(None),
            SessionLogEntry.event_type.in_(["import_complete", "import_error"]),
        )
        interrupted = [
            row.id
            for row in db.query(SessionModel.id).filter(
                SessionModel.source == "drone",  # a Tesla session has nothing to import
                func.coalesce(SessionModel.photo_count, 0) == 0,
                SessionModel.id.not_in(ended),
            )
        ]
        reason = "The import did not finish. Import the folder again to get every photo"
        for session_id in interrupted:
            _record_failed_import(db, session_id, reason)
            with _progress_lock:
                _progress[session_id] = {
                    "processed": 0, "total": 0, "skipped": 0, "status": "error", "error": reason,
                }
        return len(interrupted)
    finally:
        db.close()


def build_footprint(img: Image, cfg) -> Footprint | None:
    """Footprint row for ``img``'s current position, or None without a position and flying height.

    Ingest and flight-log GPS sync both derive footprints here, so a synced
    image gets exactly the footprint ingest would have given it at that
    position. ``cfg`` is the loaded app config (camera FOV, target CRS).
    Errors from ``compute_footprint`` propagate; callers decide how to log them.
    """
    if img.latitude is None or img.longitude is None or img.altitude_m is None:
        return None
    # Height above sea level says nothing about the ground the photo covers.
    if img.altitude_is_msl:
        return None
    fp = compute_footprint(
        lat=img.latitude,
        lon=img.longitude,
        altitude_m=img.altitude_m,
        fov_horizontal_deg=cfg.fov_horizontal_deg,
        fov_vertical_deg=cfg.fov_vertical_deg,
        yaw_deg=img.yaw,
        target_crs=cfg.target_crs,
        gimbal_pitch=img.gimbal_pitch,
    )
    if not fp:
        return None
    return Footprint(
        image_id=img.id,
        geom_wkt=fp.get("geom_wkt"),
        geom_geojson=fp.get("geom_geojson"),
        ground_width_m=fp.get("ground_width_m"),
        ground_height_m=fp.get("ground_height_m"),
        heading_estimated=fp.get("heading_estimated", True),
        pitch_oblique=fp.get("pitch_oblique", False),
    )


def _unique_filename(path: Path, root: Path, duplicate_basenames: set[str]) -> str:
    """Return a collision-free display/storage name for an imported image."""
    if os.path.normcase(path.name) not in duplicate_basenames:
        return path.name
    relative = path.relative_to(root).as_posix()
    suffix = path.suffix
    digest = sha256(relative.encode()).hexdigest()[:12]
    return f"{path.stem}__{digest}{suffix}"


def _skip_image(
    db: DBSession, session_id: int, index: int, skipped: int, path: Path, exc: Exception
) -> None:
    """Record an image that cannot be imported and move the progress past it."""
    # An unreadable file is an expected input problem; anything else is a bug
    # worth a traceback in the application log.
    logger.warning(
        "Skipped %s during import: %s",
        path.name,
        exc,
        exc_info=False if isinstance(exc, UnreadableImageError) else exc,
    )
    db.add(SessionLogEntry(
        session_id=session_id,
        event_type="image_skipped",
        message=f"Skipped {path.name}: {exc}",
    ))
    with _progress_lock:
        _progress[session_id]["processed"] = index + 1
        _progress[session_id]["skipped"] = skipped
    db.commit()


def _accepted_suffixes(ingest_cfg: dict) -> set[str]:
    """Accepted extensions from config, lowercased with a leading dot."""
    return {
        ext.lower() if ext.startswith(".") else f".{ext.lower()}"
        for ext in ingest_cfg.get("accepted_extensions", [".jpg", ".jpeg"])
    } or {".jpg", ".jpeg"}


def _find_importable(folder: Path, suffixes: set[str]) -> list[Path]:
    """Files under *folder* to import: inside it, accepted, each real file once."""
    root = folder.resolve()
    seen: set[str] = set()
    accepted: list[Path] = []
    try:
        candidates = sorted(folder.rglob("*"))
    except OSError:
        candidates = []
    for p in candidates:
        try:
            resolved = confine_path(p, root)
            if p.is_file() and p.suffix.lower() in suffixes:
                key = os.path.normcase(str(resolved))
                if key not in seen:
                    seen.add(key)
                    accepted.append(p)
        except (OSError, ValueError):
            continue
    return accepted


def _end_without_files(session_id: int, db_factory) -> None:
    reason = "No importable files found in the selected folder"
    db = db_factory()
    try:
        _record_failed_import(db, session_id, reason)
    finally:
        db.close()
        with _progress_lock:
            _progress[session_id].update(status="error", error=reason)


def _at_zero_position(exif: dict) -> bool:
    lat = exif.get("latitude")
    lon = exif.get("longitude")
    return lat is not None and lon is not None and lat == 0.0 and lon == 0.0


def _image_row(session_id: int, path: Path, filename: str, exif: dict) -> Image:
    timestamp = exif.get("timestamp")
    return Image(
        session_id=session_id,
        filename=filename,
        filepath=str(path),
        thumb_path=None,
        timestamp=timestamp,
        timestamp_has_zone=timestamp and timestamp.tzinfo is not None,
        latitude=exif.get("latitude"),
        longitude=exif.get("longitude"),
        altitude_m=exif.get("altitude_m"),
        photo_altitude_is_msl=exif.get("altitude_is_msl"),
        gps_source=exif.get("gps_source", "none"),
        yaw=exif.get("yaw"),
        gimbal_pitch=exif.get("gimbal_pitch"),
        width=exif.get("width"),
        height=exif.get("height"),
        focal_length_mm=exif.get("focal_length_mm"),
        camera_make=exif.get("camera_make"),
        camera_model=exif.get("camera_model"),
        lens_model=exif.get("lens_model"),
        focal_length_35mm=exif.get("focal_length_35mm"),
        digital_zoom_ratio=exif.get("digital_zoom_ratio"),
        # Only a completed quality score may mark the frame good/usable.
        flag=UNSCORED_FLAG,
        usable=False,
    )


def _make_thumbnail(db: DBSession, img: Image, path: Path, cfg, size: int) -> None:
    """Give *img* its preview. UnreadableImageError means the file itself is bad."""
    # Generated after the row exists so the file name can carry the image id:
    # case-variant sibling basenames (IMG.JPG vs img.jpg) collapse to the same path
    # on case-insensitive macOS APFS and silently overwrite each other's
    # thumbnails (#831).
    try:
        thumb_dir = Path(cfg.processed_dir) / str(img.session_id) / "thumbs"
        thumb_dir.mkdir(parents=True, exist_ok=True)
        dest = thumb_dir / f"{img.id}_{img.filename}"
        generate_thumbnail(str(path), str(dest), size=size)
        img.thumb_path = str(dest)
    except UnreadableImageError:
        raise
    except Exception as exc:
        # The frame itself is fine; only its preview is missing.
        logger.warning("Thumbnail generation failed for %s", img.filename, exc_info=True)
        db.add(SessionLogEntry(
            session_id=img.session_id,
            event_type="thumbnail_failed",
            message=f"Thumbnail generation failed for {img.filename}: {exc}",
        ))


def _score_quality(db: DBSession, img: Image, path: Path, has_gps: bool) -> None:
    try:
        gray = read_grayscale(str(path))
        sharpness = score_sharpness(gray)
        brightness = score_brightness(gray)
        del gray  # a full-size frame; not needed for the rest of this one
        flag = flag_image(sharpness, brightness, has_gps)
        img.sharpness_score = sharpness
        img.brightness_score = brightness
        img.flag = flag
        img.usable = flag == "good"
    except Exception as exc:
        # The frame keeps flag=UNSCORED_FLAG and usable=False.
        logger.warning("Quality scoring failed for %s", img.filename, exc_info=True)
        db.add(SessionLogEntry(
            session_id=img.session_id,
            event_type="quality_failed",
            message=f"Quality scoring failed for {img.filename}: {exc}",
        ))


def _add_footprint(db: DBSession, img: Image, cfg) -> None:
    try:
        footprint = build_footprint(img, cfg)
        if footprint is not None:
            db.add(footprint)
    except Exception:
        # Footprint stays best-effort, but a silent failure reads as
        # "no coverage data" in the UI — say so in the log (#640).
        logger.warning("Footprint computation failed for %s", img.filename, exc_info=True)


def _add_image(
    db: DBSession, session_id: int, path: Path, filename: str, exif: dict, cfg, size: int
) -> Exception | None:
    """Add one image and its derived rows, uncommitted.

    Returns the error instead when the pixel data does not decode (e.g. a copy cut
    short); the row is rolled back so the caller can skip the file.
    """
    img = _image_row(session_id, path, filename, exif)
    db.add(img)
    db.flush()
    try:
        _make_thumbnail(db, img, path, cfg, size)
    except UnreadableImageError as exc:
        db.rollback()
        return exc
    has_gps = exif.get("latitude") is not None and exif.get("longitude") is not None
    _score_quality(db, img, path, has_gps)
    _add_footprint(db, img, cfg)
    return None


def _import_files(
    db: DBSession, session_id: int, root: Path, files: list[Path], ingest_cfg: dict
) -> tuple[int, int]:
    """Import the files one commit at a time. Returns (imported, skipped)."""
    from ..core.config import load_config  # lazy import to avoid circular

    duplicate_basenames = {
        name
        for name, count in Counter(os.path.normcase(path.name) for path in files).items()
        if count > 1
    }
    filter_zero_gps = bool(ingest_cfg.get("filter_zero_gps", True))
    imported = 0
    skipped = 0
    cfg = load_config()
    thumb_size = int(ingest_cfg.get("thumbnail_size_px", cfg.thumbnail_size_px))

    for i, path in enumerate(files):
        filename = _unique_filename(path, root, duplicate_basenames)
        try:
            exif = extract_exif(str(path))
        except Exception as exc:  # noqa: BLE001 - recorded by _skip_image
            # One unreadable image must not fail the whole batch: skip it.
            # extract_exif raises UnreadableImageError for a file that is
            # not an image at all (#943).
            skipped += 1
            _skip_image(db, session_id, i, skipped, path, exc)
            continue

        # filter_zero_gps: skip images where both lat and lon are exactly 0.0.
        if filter_zero_gps and _at_zero_position(exif):
            with _progress_lock:
                _progress[session_id]["processed"] = i + 1
            continue

        unreadable = _add_image(db, session_id, path, filename, exif, cfg, thumb_size)
        if unreadable is not None:
            skipped += 1
            _skip_image(db, session_id, i, skipped, path, unreadable)
            continue

        imported += 1
        with _progress_lock:
            _progress[session_id]["processed"] = i + 1
        db.commit()

    return imported, skipped


def _record_completed_import(db: DBSession, session_id: int, imported: int, skipped: int) -> None:
    session = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not session:
        return
    session.photo_count = imported
    # Counted from the rows: photos can be edited in Review while others import.
    db.flush()
    update_usable_count(db, [session_id])
    db.refresh(session)
    db.add(SessionLogEntry(
        session_id=session_id,
        event_type="import_complete",
        photo_count=imported,
        message=f"Imported {imported} images, {session.usable_count} usable, {skipped} skipped",
    ))
    db.commit()


def _record_crashed_import(db: DBSession, session_id: int, exc: Exception) -> None:
    with _progress_lock:
        _progress[session_id]["status"] = "error"
        _progress[session_id]["error"] = str(exc)
    try:
        db.rollback()
        _record_failed_import(db, session_id, f"Import failed: {exc}")
    except Exception:
        logger.exception("Could not record the failed import of session %s", session_id)


def _run(session_id: int, folder: Path, db_factory) -> None:
    from ..core.config import get_ingest_config  # lazy import to avoid circular

    ingest_cfg = get_ingest_config()
    suffixes = _accepted_suffixes(ingest_cfg)
    root = folder.resolve()
    accepted_files = _find_importable(folder, suffixes)
    with _progress_lock:
        _progress[session_id] = {
            "processed": 0,
            "total": len(accepted_files),
            "skipped": 0,
            "status": "running",
        }
    if not accepted_files:
        _end_without_files(session_id, db_factory)
        return

    db: DBSession = db_factory()
    try:
        imported, skipped = _import_files(db, session_id, root, accepted_files, ingest_cfg)
        _record_completed_import(db, session_id, imported, skipped)
        with _progress_lock:
            _progress[session_id]["status"] = "done"
        invalidate_storage_summary_cache()
    except Exception as exc:
        logger.exception("Import failed for session %s", session_id)
        _record_crashed_import(db, session_id, exc)
    finally:
        db.close()


def start_import(session_id: int, folder: Path, db_factory) -> None:
    """Launch import pipeline in a background thread."""
    with _progress_lock:
        _progress[session_id] = {"processed": 0, "total": 0, "status": "pending"}
    t = threading.Thread(target=_run, args=(session_id, folder, db_factory), daemon=True)
    t.start()
