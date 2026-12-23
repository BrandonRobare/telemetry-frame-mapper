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
    """Footprint row for ``img``'s current position, or None without a full position.

    Ingest and flight-log GPS sync both derive footprints here, so a synced
    image gets exactly the footprint ingest would have given it at that
    position. ``cfg`` is the loaded app config (camera FOV, target CRS).
    Errors from ``compute_footprint`` propagate; callers decide how to log them.
    """
    if img.latitude is None or img.longitude is None or img.altitude_m is None:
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
        exc_info=not isinstance(exc, UnreadableImageError),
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


def _run(session_id: int, folder: Path, db_factory) -> None:
    from ..core.config import get_ingest_config, load_config  # lazy import to avoid circular

    ingest_cfg = get_ingest_config()

    # Build accepted-suffix set from config (normalise to lowercase with leading dot).
    _raw_extensions = ingest_cfg.get("accepted_extensions", [".jpg", ".jpeg"])
    _ACCEPTED_SUFFIXES: set[str] = {
        ext.lower() if ext.startswith(".") else f".{ext.lower()}"
        for ext in _raw_extensions
    } or {".jpg", ".jpeg"}

    filter_zero_gps: bool = bool(ingest_cfg.get("filter_zero_gps", True))

    root = folder.resolve()
    seen: set[str] = set()
    accepted_files: list[Path] = []
    try:
        candidates = sorted(folder.rglob("*"))
    except OSError:
        candidates = []
    for p in candidates:
        try:
            resolved = confine_path(p, root)
            if p.is_file() and p.suffix.lower() in _ACCEPTED_SUFFIXES:
                key = os.path.normcase(str(resolved))
                if key not in seen:
                    seen.add(key)
                    accepted_files.append(p)
        except (OSError, ValueError):
            continue
    total = len(accepted_files)
    with _progress_lock:
        _progress[session_id] = {
            "processed": 0,
            "total": total,
            "skipped": 0,
            "status": "running",
        }
    if not accepted_files:
        reason = "No importable files found in the selected folder"
        db = db_factory()
        try:
            _record_failed_import(db, session_id, reason)
        finally:
            db.close()
            with _progress_lock:
                _progress[session_id].update(status="error", error=reason)
        return

    duplicate_basenames = {
        name
        for name, count in Counter(os.path.normcase(path.name) for path in accepted_files).items()
        if count > 1
    }

    db: DBSession = db_factory()
    try:
        imported = 0
        skipped = 0
        cfg = load_config()
        ingest_thumbnail_size: int = int(ingest_cfg.get("thumbnail_size_px", cfg.thumbnail_size_px))

        for i, accepted_file in enumerate(accepted_files):
            filename = _unique_filename(accepted_file, root, duplicate_basenames)
            try:
                exif = extract_exif(str(accepted_file))
            except Exception as exc:  # noqa: BLE001 - recorded by _skip_image
                # One unreadable image must not fail the whole batch: skip it.
                # extract_exif raises UnreadableImageError for a file that is
                # not an image at all (#943).
                skipped += 1
                _skip_image(db, session_id, i, skipped, accepted_file, exc)
                continue

            # filter_zero_gps: skip images where both lat and lon are exactly 0.0.
            lat = exif.get("latitude")
            lon = exif.get("longitude")
            if (
                filter_zero_gps
                and lat is not None
                and lon is not None
                and lat == 0.0
                and lon == 0.0
            ):
                with _progress_lock:
                    _progress[session_id]["processed"] = i + 1
                continue

            # generate thumbnail into processed_dir/<session_id>/thumbs/
            thumb_path = None

            timestamp = exif.get("timestamp")
            img = Image(
                session_id=session_id,
                filename=filename,
                filepath=str(accepted_file),
                thumb_path=None,
                timestamp=timestamp,
                timestamp_has_zone=timestamp and timestamp.tzinfo is not None,
                latitude=exif.get("latitude"),
                longitude=exif.get("longitude"),
                altitude_m=exif.get("altitude_m"),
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
            db.add(img)
            db.flush()

            # Generate the thumbnail after the row exists so the file name can
            # carry the image id: case-variant sibling basenames (IMG.JPG vs
            # img.jpg) collapse to the same path on case-insensitive macOS
            # APFS and silently overwrite each other's thumbnails (#831).
            thumb_path = None
            try:
                thumb_dir = Path(cfg.processed_dir) / str(session_id) / "thumbs"
                thumb_dir.mkdir(parents=True, exist_ok=True)
                dest = thumb_dir / f"{img.id}_{filename}"
                generate_thumbnail(str(accepted_file), str(dest), size=ingest_thumbnail_size)
                thumb_path = str(dest)
            except UnreadableImageError as exc:
                # The header parsed but the pixel data does not decode (e.g. a
                # copy cut short): drop the uncommitted row and skip the file.
                db.rollback()
                skipped += 1
                _skip_image(db, session_id, i, skipped, accepted_file, exc)
                continue
            except Exception as exc:
                # The frame itself is fine; only its preview is missing.
                logger.warning("Thumbnail generation failed for %s", filename, exc_info=True)
                db.add(SessionLogEntry(
                    session_id=session_id,
                    event_type="thumbnail_failed",
                    message=f"Thumbnail generation failed for {filename}: {exc}",
                ))
            img.thumb_path = thumb_path

            try:
                gray = read_grayscale(str(accepted_file))
                sharpness = score_sharpness(gray)
                brightness = score_brightness(gray)
                del gray  # a full-size frame; not needed for the rest of this one
                has_gps = exif.get("latitude") is not None and exif.get("longitude") is not None
                flag = flag_image(sharpness, brightness, has_gps)
                img.sharpness_score = sharpness
                img.brightness_score = brightness
                img.flag = flag
                img.usable = flag == "good"
            except Exception as exc:
                # The frame keeps flag=UNSCORED_FLAG and usable=False.
                logger.warning("Quality scoring failed for %s", filename, exc_info=True)
                db.add(SessionLogEntry(
                    session_id=session_id,
                    event_type="quality_failed",
                    message=f"Quality scoring failed for {filename}: {exc}",
                ))

            imported += 1

            try:
                footprint = build_footprint(img, cfg)
                if footprint is not None:
                    db.add(footprint)
            except Exception:
                # Footprint stays best-effort, but a silent failure reads as
                # "no coverage data" in the UI — say so in the log (#640).
                logger.warning(
                    "Footprint computation failed for %s", filename, exc_info=True
                )

            with _progress_lock:
                _progress[session_id]["processed"] = i + 1
            db.commit()

        session = db.query(SessionModel).filter(SessionModel.id == session_id).first()
        if session:
            session.photo_count = imported
            # Counted from the rows: photos can be edited in Review while others import.
            db.flush()
            update_usable_count(db, [session_id])
            db.refresh(session)
            usable = session.usable_count
            db.add(SessionLogEntry(
                session_id=session_id,
                event_type="import_complete",
                photo_count=imported,
                message=f"Imported {imported} images, {usable} usable, {skipped} skipped",
            ))
            db.commit()
        with _progress_lock:
            _progress[session_id]["status"] = "done"
        invalidate_storage_summary_cache()
    except Exception as exc:
        logger.exception("Import failed for session %s", session_id)
        with _progress_lock:
            _progress[session_id]["status"] = "error"
            _progress[session_id]["error"] = str(exc)
        try:
            db.rollback()
            _record_failed_import(db, session_id, f"Import failed: {exc}")
        except Exception:
            logger.exception("Could not record the failed import of session %s", session_id)
    finally:
        db.close()


def start_import(session_id: int, folder: Path, db_factory) -> None:
    """Launch import pipeline in a background thread."""
    with _progress_lock:
        _progress[session_id] = {"processed": 0, "total": 0, "status": "pending"}
    t = threading.Thread(target=_run, args=(session_id, folder, db_factory), daemon=True)
    t.start()
