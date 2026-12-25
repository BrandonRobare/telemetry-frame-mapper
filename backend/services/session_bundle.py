from __future__ import annotations

import json
import os
import shutil
import zipfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path, PureWindowsPath
from uuid import uuid4

from sqlalchemy import DateTime
from sqlalchemy.orm import Session as DBSession

from backend.core.config import get_config
from backend.core.paths import confine_path
from backend.db.models import (
    Annotation,
    Defect,
    DefectImage,
    FlightEntry,
    FlightLog,
    FlightLogPoint,
    Footprint,
    Image,
    Measurement,
    Reconstruction,
    ReconstructionFrame,
    Session,
    SessionFrameSelection,
    SessionLogEntry,
)
from backend.services.job_queue import (
    _OUTPUT_COLUMN_PREFIXES,
    LIVE_JOB_STATUSES,
    LIVE_RECONSTRUCTION_STATUSES,
)

# Paths bundled as files (not directories — e.g. colmap_dir is skipped, too large).
_IMAGE_PATH_FIELDS = ("filepath", "thumb_path")
_FLIGHT_LOG_PATH_FIELDS = ("filepath",)
_RECONSTRUCTION_PATH_FIELDS = (
    "splat_path",
    "splat_preview_path",
    "splat_medium_path",
    "thumb_path",
    "pointcloud_path",
    "mesh_glb_path",
    "mesh_obj_path",
    "mesh_mtl_path",
    "flythrough_path",
    "ortho_path",
    "semantic_labels_path",
)

# Every path-bearing column on a restorable model, including the ones that are NOT
# bundled as artifacts (colmap_dir, coverage_gaps_path, folder_path). manifest.json is
# attacker-controlled input, so a restored row may only ever carry a path this module
# wrote itself: these are all nulled before construction, and _restore_artifact then
# repopulates only the fields whose files were genuinely in the archive. Without this,
# a crafted manifest could point splat_path at any file the server can read.
_PATH_COLUMNS = {
    Session: ("folder_path",),
    Image: _IMAGE_PATH_FIELDS,
    FlightLog: _FLIGHT_LOG_PATH_FIELDS,
    Reconstruction: _RECONSTRUCTION_PATH_FIELDS + ("colmap_dir", "coverage_gaps_path"),
}

# Archive contents are untrusted even when the archive file itself is confined to a
# configured data root. Keep the ceiling high enough for real session artifacts while
# bounding the disk and CPU a single restore can consume.
MAX_ZIP_ENTRY_COUNT = 10_000
MAX_ZIP_ENTRY_SIZE = 2 * 1024**3
MAX_ZIP_TOTAL_SIZE = 8 * 1024**3
MAX_ZIP_COMPRESSION_RATIO = 100

_EXPORT_TYPE = "session_archive_bundle"
# Raise when older releases can no longer restore the result. Releases up to 3.5.0
# wrote no number at all, which means 1.
_FORMAT_VERSION = 1


def _sanitize_restored_row(model_cls, data: dict) -> dict:
    """Strip untrusted filesystem paths from a manifest row before it becomes a model."""
    for column in _PATH_COLUMNS.get(model_cls, ()):
        data[column] = None
    if model_cls is Image and data.get("filename"):
        # PureWindowsPath (not PurePath) so "/", "\" and drive letters are stripped on
        # any host OS — the filename is later joined onto the COLMAP workspace directory.
        data["filename"] = PureWindowsPath(str(data["filename"])).name
    return data


def _dump(obj) -> dict:
    """Dump a model row's columns to a JSON-safe dict (datetimes -> isoformat)."""
    out = {}
    for col in obj.__table__.columns:
        val = getattr(obj, col.name)
        if isinstance(val, datetime):
            val = val.isoformat()
        out[col.name] = val
    return out


def _restore_datetimes(model_cls, data: dict) -> dict:
    """Parse ISO datetime strings back to datetime for the model's DateTime columns."""
    out = dict(data)
    for col in model_cls.__table__.columns:
        if isinstance(col.type, DateTime) and isinstance(out.get(col.name), str):
            out[col.name] = datetime.fromisoformat(out[col.name])
    return out


def _bundle_artifacts(
    zf: zipfile.ZipFile, manifest: dict, category: str, path_fields: tuple
) -> None:
    """Write any existing files referenced by ``path_fields`` into the zip and
    record where, so restore can copy them back and rewrite the DB path."""
    for rec in manifest[category]:
        for field in path_fields:
            raw = rec.get(field)
            if not raw:
                continue
            p = Path(raw)
            if not p.is_file():
                continue
            archive_path = f"artifacts/{category}/{rec['id']}/{field}/{p.name}"
            zf.write(p, archive_path)
            manifest["artifacts"].append(
                {
                    "table": category,
                    "row_id": rec["id"],
                    "field": field,
                    "archive_path": archive_path,
                }
            )


def build_session_archive(zip_path: Path, session: Session, db: DBSession) -> dict:
    """Build a portable .zip of a session: its row, every cascaded child row
    (serialized to JSON), and any artifact files that exist on disk."""

    exports_root = Path(get_config().exports_dir)
    try:
        zip_path = confine_path(zip_path, exports_root, reject_aliases=True)
    except ValueError as exc:
        raise ValueError("Session archive path is outside exports directory") from exc

    images = db.query(Image).filter(Image.session_id == session.id).all()
    image_ids = [i.id for i in images]
    footprints = (
        db.query(Footprint).filter(Footprint.image_id.in_(image_ids)).all() if image_ids else []
    )
    flight_logs = db.query(FlightLog).filter(FlightLog.session_id == session.id).all()
    flight_log_ids = [f.id for f in flight_logs]
    flight_log_points = (
        db.query(FlightLogPoint).filter(FlightLogPoint.flight_log_id.in_(flight_log_ids)).all()
        if flight_log_ids
        else []
    )
    flight_entries = db.query(FlightEntry).filter(FlightEntry.session_id == session.id).all()
    log_entries = db.query(SessionLogEntry).filter(SessionLogEntry.session_id == session.id).all()
    reconstructions = db.query(Reconstruction).filter(Reconstruction.session_id == session.id).all()
    rec_ids = [r.id for r in reconstructions]
    frames = (
        db.query(ReconstructionFrame).filter(ReconstructionFrame.reconstruction_id.in_(rec_ids)).all()
        if rec_ids
        else []
    )
    annotations = (
        db.query(Annotation).filter(Annotation.reconstruction_id.in_(rec_ids)).all()
        if rec_ids
        else []
    )
    measurements = (
        db.query(Measurement).filter(Measurement.reconstruction_id.in_(rec_ids)).all()
        if rec_ids
        else []
    )
    frame_selections = (
        db.query(SessionFrameSelection).filter(SessionFrameSelection.session_id == session.id).all()
    )
    defects = db.query(Defect).filter(Defect.session_id == session.id).all()
    defect_ids = [d.id for d in defects]
    defect_images = (
        db.query(DefectImage).filter(DefectImage.defect_id.in_(defect_ids)).all()
        if defect_ids
        else []
    )

    manifest = {
        "export_type": _EXPORT_TYPE,
        "format_version": _FORMAT_VERSION,
        "session": _dump(session),
        "images": [_dump(i) for i in images],
        "footprints": [_dump(f) for f in footprints],
        "flight_logs": [_dump(f) for f in flight_logs],
        "flight_log_points": [_dump(p) for p in flight_log_points],
        "flight_entries": [_dump(f) for f in flight_entries],
        "log_entries": [_dump(e) for e in log_entries],
        "reconstructions": [_dump(r) for r in reconstructions],
        "reconstruction_frames": [_dump(f) for f in frames],
        "annotations": [_dump(a) for a in annotations],
        "measurements": [_dump(m) for m in measurements],
        "frame_selections": [_dump(s) for s in frame_selections],
        "defects": [_dump(d) for d in defects],
        "defect_images": [_dump(di) for di in defect_images],
        "artifacts": [],
    }

    zip_path.parent.mkdir(parents=True, exist_ok=True)
    staged = zip_path.with_name(f".{zip_path.name}.{uuid4().hex}.tmp")
    try:
        with zipfile.ZipFile(staged, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            _bundle_artifacts(zf, manifest, "images", _IMAGE_PATH_FIELDS)
            _bundle_artifacts(zf, manifest, "flight_logs", _FLIGHT_LOG_PATH_FIELDS)
            _bundle_artifacts(zf, manifest, "reconstructions", _RECONSTRUCTION_PATH_FIELDS)
            zf.writestr("manifest.json", json.dumps(manifest, indent=2))
        os.replace(staged, zip_path)
    finally:
        staged.unlink(missing_ok=True)

    manifest["bundle_path"] = str(zip_path)
    return manifest


def _restore_root(new_session_id: int) -> Path:
    return Path(get_config().imports_dir) / "restored_sessions" / str(new_session_id)


def _staging_root() -> Path:
    return Path(get_config().imports_dir) / "restored_sessions" / f".staging-{uuid4().hex}"


def _validate_archive_budget(zf: zipfile.ZipFile) -> None:
    infos = zf.infolist()
    if len(infos) > MAX_ZIP_ENTRY_COUNT:
        raise ValueError("Archive has too many entries")

    total_size = 0
    for info in infos:
        if info.file_size > MAX_ZIP_ENTRY_SIZE:
            raise ValueError("Archive entry exceeds size limit")
        total_size += info.file_size
        if total_size > MAX_ZIP_TOTAL_SIZE:
            raise ValueError("Archive exceeds uncompressed size limit")
        if info.file_size and (
            not info.compress_size
            or info.file_size / info.compress_size > MAX_ZIP_COMPRESSION_RATIO
        ):
            raise ValueError("Archive entry has suspicious compression ratio")


def _read_manifest(zf: zipfile.ZipFile) -> dict:
    """The manifest of an archive this version can restore, or ValueError."""
    names = zf.namelist()
    if len(set(names)) != len(names):
        raise ValueError("Archive holds two files with the same name")
    try:
        manifest = json.loads(zf.read("manifest.json"))
    except (KeyError, ValueError) as exc:
        raise ValueError("Not a session archive: it has no readable manifest.json") from exc
    if not isinstance(manifest, dict) or manifest.get("export_type") != _EXPORT_TYPE:
        raise ValueError("Not a session archive")
    version = manifest.get("format_version", _FORMAT_VERSION)
    if type(version) is not int or version < 1:
        raise ValueError("Not a session archive: unreadable format version")
    if version > _FORMAT_VERSION:
        raise ValueError("This archive was made by a newer version; update the app to restore it")
    return manifest


def _copy_zip_entry(zf: zipfile.ZipFile, info: zipfile.ZipInfo, dest: Path) -> None:
    copied = 0
    try:
        with zf.open(info) as src, open(dest, "wb") as out:
            while chunk := src.read(1024 * 1024):
                copied += len(chunk)
                if copied > info.file_size:
                    raise zipfile.BadZipFile("Archive entry exceeds declared size")
                out.write(chunk)
    except Exception:
        dest.unlink(missing_ok=True)
        raise
    if copied != info.file_size:
        dest.unlink(missing_ok=True)
        raise zipfile.BadZipFile("Archive entry is truncated")


def _restore_artifact(
    zf: zipfile.ZipFile,
    manifest: dict,
    table: str,
    old_row_id: int,
    field: str,
    staging_root: Path,
    restore_root: Path | None = None,
) -> str | None:
    """Copy an artifact into staging and return its eventual path in ``restore_root``."""
    entry = next(
        (
            a
            for a in manifest["artifacts"]
            if a["table"] == table and a["row_id"] == old_row_id and a["field"] == field
        ),
        None,
    )
    if entry is None:
        return None

    archive_path = entry["archive_path"]
    relative_path = Path(archive_path).relative_to("artifacts")
    dest = staging_root / relative_path
    # A crafted bundle can carry an archive_path like "artifacts/../../etc/foo" that
    # escapes staging_root (zip-slip). Reject anything that resolves outside it.
    try:
        dest = confine_path(dest, staging_root)
    except ValueError as exc:
        raise ValueError(f"Archive entry escapes restore directory: {archive_path}") from exc
    dest.parent.mkdir(parents=True, exist_ok=True)
    _copy_zip_entry(zf, zf.getinfo(archive_path), dest)
    return str((restore_root or staging_root) / relative_path)


def _create_session(db: DBSession, row: dict) -> Session:
    data = _sanitize_restored_row(Session, _restore_datetimes(Session, row))
    data.pop("id", None)
    # project_id points outside the bundle (projects aren't archived) — drop it.
    data["project_id"] = None
    # Tesla sessions are never archived, so a manifest that claims to be one is forged.
    data.pop("source", None)
    session = Session(**data)
    db.add(session)
    db.flush()
    return session


@dataclass
class _ArtifactRestore:
    """Where one restore reads artifacts from and writes them to."""

    zf: zipfile.ZipFile
    manifest: dict
    staging_root: Path
    restore_root: Path

    def apply(self, table: str, old_id: int, data: dict, fields: tuple) -> None:
        """Point *data* at the files the archive really holds for this row."""
        for field in fields:
            restored = _restore_artifact(
                self.zf, self.manifest, table, old_id, field, self.staging_root, self.restore_root
            )
            if restored:
                data[field] = restored


def _restore_images(db: DBSession, files: _ArtifactRestore, session_id: int) -> dict[int, int]:
    id_map: dict[int, int] = {}
    for row in files.manifest["images"]:
        old_id = row["id"]
        data = _sanitize_restored_row(Image, _restore_datetimes(Image, row))
        data.pop("id", None)
        data["session_id"] = session_id
        files.apply("images", old_id, data, _IMAGE_PATH_FIELDS)
        if not data.get("filepath"):
            # filepath is NOT NULL, but the source file was absent when the archive
            # was built (_bundle_artifacts skips non-files). Point at where it would
            # have landed rather than keeping the source machine's untrusted path.
            data["filepath"] = str(files.restore_root / "missing" / (data.get("filename") or ""))
        img = Image(**data)
        db.add(img)
        db.flush()
        id_map[old_id] = img.id
    return id_map


def _restore_flight_logs(
    db: DBSession, files: _ArtifactRestore, session_id: int
) -> dict[int, int]:
    id_map: dict[int, int] = {}
    for row in files.manifest["flight_logs"]:
        old_id = row["id"]
        data = _sanitize_restored_row(FlightLog, _restore_datetimes(FlightLog, row))
        data.pop("id", None)
        data["session_id"] = session_id
        files.apply("flight_logs", old_id, data, _FLIGHT_LOG_PATH_FIELDS)
        log = FlightLog(**data)
        db.add(log)
        db.flush()
        id_map[old_id] = log.id
    return id_map


def _restore_child_rows(
    db: DBSession, model_cls, rows: list, parent_key: str, id_map: dict[int, int]
) -> None:
    """Add rows under their restored parent, dropping any whose parent is not bundled."""
    for row in rows:
        data = _restore_datetimes(model_cls, row)
        data.pop("id", None)
        old_parent_id = data.pop(parent_key)
        if old_parent_id not in id_map:
            continue
        data[parent_key] = id_map[old_parent_id]
        db.add(model_cls(**data))


def _restore_session_rows(db: DBSession, model_cls, rows: list, session_id: int) -> None:
    for row in rows:
        data = _restore_datetimes(model_cls, row)
        data.pop("id", None)
        data["session_id"] = session_id
        db.add(model_cls(**data))


def _fail_live_work(data: dict) -> None:
    """No job comes with an archive, so nothing restored may look like it is running."""
    # Two live rows would also break the one-live-run index (#1007).
    if data.get("status") in LIVE_RECONSTRUCTION_STATUSES:
        data["status"] = data["step"] = "failed"
        data["error_msg"] = "Archived while still running; start the reconstruction again"
    # Same for each output: a live one would refuse a new export until restart.
    for prefix in _OUTPUT_COLUMN_PREFIXES.values():
        if data.get(f"{prefix}_status") in LIVE_JOB_STATUSES:
            data[f"{prefix}_status"] = "failed"
            data[f"{prefix}_error"] = "Archived while still running; start it again"


def _restore_reconstructions(
    db: DBSession, files: _ArtifactRestore, session_id: int
) -> dict[int, int]:
    id_map: dict[int, int] = {}
    pending_parent: list[tuple[int, int | None]] = []
    for row in files.manifest["reconstructions"]:
        old_id = row["id"]
        data = _sanitize_restored_row(Reconstruction, _restore_datetimes(Reconstruction, row))
        old_parent = data.pop("parent_reconstruction_id", None)
        data.pop("id", None)
        data["session_id"] = session_id
        data["parent_reconstruction_id"] = None
        _fail_live_work(data)
        files.apply("reconstructions", old_id, data, _RECONSTRUCTION_PATH_FIELDS)
        rec = Reconstruction(**data)
        db.add(rec)
        db.flush()
        id_map[old_id] = rec.id
        pending_parent.append((rec.id, old_parent))

    # Second pass: remap parent_reconstruction_id now that every new id is
    # known. Any parent outside the bundle is dropped (left as None).
    for new_id, old_parent in pending_parent:
        if old_parent is not None and old_parent in id_map:
            rec = db.query(Reconstruction).filter(Reconstruction.id == new_id).first()
            rec.parent_reconstruction_id = id_map[old_parent]
    return id_map


def _restore_reconstruction_frames(
    db: DBSession, rows: list, rec_ids: dict[int, int], image_ids: dict[int, int]
) -> None:
    for row in rows:
        old_rec_id = row["reconstruction_id"]
        old_image_id = row["image_id"]
        if old_rec_id not in rec_ids or old_image_id not in image_ids:
            continue
        db.add(
            ReconstructionFrame(
                reconstruction_id=rec_ids[old_rec_id],
                image_id=image_ids[old_image_id],
                colmap_error_px=row.get("colmap_error_px"),
            )
        )


def _restore_frame_selections(
    db: DBSession, rows: list, session_id: int, image_ids: dict[int, int]
) -> None:
    for row in rows:
        old_image_id = row["image_id"]
        if old_image_id not in image_ids:
            continue
        db.add(SessionFrameSelection(session_id=session_id, image_id=image_ids[old_image_id]))


def _restore_defects(
    db: DBSession, manifest: dict, session_id: int, image_ids: dict[int, int]
) -> dict[int, int]:
    id_map: dict[int, int] = {}
    for row in manifest["defects"]:
        old_id = row["id"]
        data = _restore_datetimes(Defect, row)
        data.pop("id", None)
        data["session_id"] = session_id
        defect = Defect(**data)
        db.add(defect)
        db.flush()
        id_map[old_id] = defect.id

    for row in manifest["defect_images"]:
        old_defect_id = row["defect_id"]
        old_image_id = row["image_id"]
        if old_defect_id not in id_map or old_image_id not in image_ids:
            continue
        db.add(DefectImage(defect_id=id_map[old_defect_id], image_id=image_ids[old_image_id]))
    return id_map


def _publish_files(db: DBSession, session: Session, staging_root: Path, restore_root: Path) -> None:
    """Move staged files into place; if that fails, remove the committed session."""
    try:
        if restore_root.exists():
            raise ValueError("Restore destination already exists")
        staging_root.replace(restore_root)
    except Exception:
        db.delete(session)
        db.commit()
        raise


def _restore_session_archive(zip_path: Path, db: DBSession, staging_root: Path) -> dict:
    """Restore a session archive as a brand-new session (fresh IDs). Never
    touches or clobbers any existing session."""
    with zipfile.ZipFile(zip_path) as zf:
        _validate_archive_budget(zf)
        manifest = _read_manifest(zf)

        session = _create_session(db, manifest["session"])
        restore_root = _restore_root(session.id)
        session.folder_path = str(restore_root)
        staging_root.mkdir(parents=True, exist_ok=False)
        files = _ArtifactRestore(zf, manifest, staging_root, restore_root)

        image_ids = _restore_images(db, files, session.id)
        _restore_child_rows(db, Footprint, manifest["footprints"], "image_id", image_ids)
        log_ids = _restore_flight_logs(db, files, session.id)
        _restore_child_rows(
            db, FlightLogPoint, manifest["flight_log_points"], "flight_log_id", log_ids
        )
        _restore_session_rows(db, FlightEntry, manifest["flight_entries"], session.id)
        _restore_session_rows(db, SessionLogEntry, manifest["log_entries"], session.id)
        rec_ids = _restore_reconstructions(db, files, session.id)
        _restore_reconstruction_frames(db, manifest["reconstruction_frames"], rec_ids, image_ids)
        for model_cls, key in ((Annotation, "annotations"), (Measurement, "measurements")):
            _restore_child_rows(db, model_cls, manifest[key], "reconstruction_id", rec_ids)
        _restore_frame_selections(db, manifest["frame_selections"], session.id, image_ids)
        defect_ids = _restore_defects(db, manifest, session.id, image_ids)

        # Single commit: the restore reads an untrusted archive, so a failure part-way
        # through must leave no rows behind. Previously each table committed as it went,
        # so a malformed manifest stranded a half-restored session on every attempt.
        db.commit()
        _publish_files(db, session, staging_root, restore_root)

    return {
        "session_id": session.id,
        "image_count": len(image_ids),
        "flight_log_count": len(log_ids),
        "reconstruction_count": len(rec_ids),
        "defect_count": len(defect_ids),
    }


def restore_session_archive(zip_path: Path, db: DBSession) -> dict:
    """Restore an archive transactionally, publishing files only after the DB commit."""
    staging_root = _staging_root()
    try:
        return _restore_session_archive(zip_path, db, staging_root)
    except Exception:
        db.rollback()
        shutil.rmtree(staging_root, ignore_errors=True)
        raise
