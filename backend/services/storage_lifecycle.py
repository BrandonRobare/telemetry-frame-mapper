from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session as DBSession

from backend.core.config import AppConfig
from backend.core.paths import confine_path
from backend.db.models import Image, Reconstruction, ReconstructionFrame, SessionLogEntry
from backend.db.models import Session as SessionModel
from backend.services.artifact_backup import BackupError, sqlite_database_path
from backend.services.artifact_cleanup import owned_upload_dir, upload_is_referenced
from backend.services.job_queue import LIVE_RECONSTRUCTION_STATUSES

logger = logging.getLogger(__name__)

# Reconstruction columns holding a path to an artifact this policy may sweep.
# Each candidate carries the column it came from so the execute pass can null it
# once the file is gone (#644).
_ARTIFACT_PATH_FIELDS = (
    "splat_path",
    "splat_preview_path",
    "splat_medium_path",
    "pointcloud_path",
    "mesh_glb_path",
    "mesh_obj_path",
    "mesh_mtl_path",
    "flythrough_path",
    "coverage_gaps_path",
)

# ---- Policy model ----------------------------------------------------------


class PolicyRule:
    """A single cleanup rule.  Set exactly one of *age_days* or *disk_pct*."""

    def __init__(
        self,
        *,
        target: str,
        age_days: int | None = None,
        disk_pct: float | None = None,
    ):
        has_age = age_days is not None
        has_disk = disk_pct is not None
        if (not has_age and not has_disk) or (has_age and has_disk):
            raise ValueError("Set exactly one of age_days or disk_pct")
        self.target = target
        self.age_days = age_days
        self.disk_pct = disk_pct
        # Archive-vs-delete is decided once, here, and never re-inferred from
        # age_days downstream (#642). Disk pressure must actually free bytes and
        # the archive root can share the volume, so it deletes; age-based sweeps
        # archive to stay recoverable.
        self.action = "archive" if has_age else "delete"


# ---- Candidate discovery ----------------------------------------------------


def database_files() -> set[Path]:
    """The live SQLite file and its sidecars, even outside data_dir."""
    try:
        database = sqlite_database_path()
    except BackupError:  # In-memory SQLite has no files to protect.
        return set()
    return {Path(f"{database}{suffix}") for suffix in ("", "-journal", "-wal", "-shm")}


def protects_database(path: Path, protected: set[Path]) -> bool:
    """Check resolved files and whole folders before offering them for cleanup."""
    for file in protected:
        if file.is_relative_to(path):
            return True
        # Also catch hard links and case aliases on case-insensitive filesystems.
        try:
            if file.samefile(path):
                return True
        except FileNotFoundError:
            continue
    return False


def _configured_roots(cfg: AppConfig) -> tuple[Path, ...]:
    return (
        Path(cfg.processed_dir).resolve(),
        Path(cfg.exports_dir).resolve(),
        Path(cfg.data_dir).resolve(),
        Path(cfg.imports_dir).resolve(),
    )


def _is_relative_to_any(path: Path, roots: tuple[Path, ...]) -> bool:
    for root in roots:
        try:
            confine_path(path, root, allow_root=True)
        except (OSError, RuntimeError, ValueError):
            continue
        return True
    return False


def _size_of(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file():
        return path.stat().st_size
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def _archive_root(cfg: AppConfig) -> Path:
    return Path(cfg.exports_dir).resolve() / "storage_archive"


def _archive_destination(path: Path, cfg: AppConfig) -> Path:
    for root in _configured_roots(cfg):
        try:
            resolved = confine_path(path, root, allow_root=True)
        except ValueError:
            continue
        rel = resolved.relative_to(root)
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        return _archive_root(cfg) / stamp / root.name / rel
    raise ValueError("path is outside configured storage roots")


def _make_cutoff(rule: PolicyRule) -> datetime | None:
    if rule.age_days is None:
        return None
    return datetime.now(UTC) - timedelta(days=rule.age_days)


def _age_from_dt(dt: datetime) -> int:
    return (datetime.now(UTC) - dt.replace(tzinfo=UTC)).days


def _age_from_file(path: Path) -> int:
    mtime = path.stat().st_mtime
    return (datetime.now(UTC) - datetime.fromtimestamp(mtime, tz=UTC)).days


def _too_young(rule: PolicyRule, cutoff: datetime | None, age: int) -> bool:
    return cutoff is not None and rule.age_days is not None and age <= rule.age_days


def _age_reason(rule: PolicyRule, age: int) -> str:
    if rule.age_days is not None:
        return f"Age {age}d > {rule.age_days}d threshold"
    return f"Disk pressure {rule.disk_pct}%"


def _only_session_for(db: DBSession, session_dir: Path) -> SessionModel | None:
    matches = (
        db.query(SessionModel)
        .filter(SessionModel.folder_path.in_([str(session_dir), str(session_dir.resolve())]))
        .all()
    )
    # No confident DB match (none, or ambiguous duplicate rows for the same
    # path) - skip rather than guess from mtime. This decides whether we delete
    # a user's data, so an unmatched directory must be left alone, not aged by
    # fallback (#643).
    return matches[0] if len(matches) == 1 else None


def _raw_frame_candidates(
    rule: PolicyRule, cutoff: datetime | None, cfg: AppConfig, db: DBSession
) -> list[dict]:
    candidates: list[dict] = []
    imports = Path(cfg.imports_dir).resolve()
    if not imports.exists():
        return candidates

    for session_dir in sorted(imports.iterdir()):
        if not session_dir.is_dir():
            continue
        session = _only_session_for(db, session_dir)
        if session is None or _photos_in_use(db, session.id):
            continue
        if session.imported_at:
            age = _age_from_dt(session.imported_at)
        else:
            age = _age_from_file(session_dir)

        if _too_young(rule, cutoff, age):
            continue

        size = _size_of(session_dir)
        if size == 0:
            continue

        candidates.append(
            {
                "path": str(session_dir.resolve()),
                "bytes": size,
                "reason": _age_reason(rule, age),
                "action": rule.action,
                "directory": True,
                "session_id": session.id,
                "session_name": session.name,
            }
        )
    return candidates


def _colmap_candidates(
    rule: PolicyRule, cutoff: datetime | None, cfg: AppConfig, db: DBSession
) -> list[dict]:
    # Only COLMAP's feature database: large, and nothing reads it once the run has
    # ended. The camera model beside it still feeds mesh and orthomosaic exports.
    roots = _configured_roots(cfg)
    candidates: list[dict] = []
    finished = db.query(Reconstruction).filter(
        Reconstruction.colmap_dir.is_not(None),
        Reconstruction.status.not_in(LIVE_RECONSTRUCTION_STATUSES),
    )
    for rec in finished:
        database = Path(rec.colmap_dir) / "database.db"
        if not database.is_file() or not _is_relative_to_any(database, roots):
            continue
        age = _age_from_file(database)
        if _too_young(rule, cutoff, age):
            continue
        candidates.append(
            {
                "path": str(database.resolve()),
                "bytes": database.stat().st_size,
                "reason": _age_reason(rule, age),
                # Not rule.action: COLMAP can rebuild it, so it is never worth archiving.
                "action": "delete",
                "directory": False,
            }
        )
    return candidates


def _artifact_candidate(
    rule: PolicyRule, rec: Reconstruction, field: str, age: int, roots: tuple[Path, ...]
) -> dict | None:
    artifact_raw = getattr(rec, field)
    if not artifact_raw:
        return None
    p = Path(artifact_raw)
    if not p.exists():
        return None
    try:
        resolved = p.resolve()
    except OSError:
        return None
    if not _is_relative_to_any(resolved, roots):
        return None
    size = p.stat().st_size if p.is_file() else _size_of(p)
    reason = (
        f"Reconstruction #{rec.id} completed {age}d ago > {rule.age_days}d threshold"
        if rule.age_days is not None
        else f"Reconstruction #{rec.id}: disk pressure {rule.disk_pct}%"
    )
    return {
        "path": str(resolved),
        "bytes": size,
        "reason": reason,
        "action": rule.action,
        "directory": p.is_dir(),
        "rec_id": rec.id,
        "field": field,
    }


def _reconstruction_artifact_candidates(
    rule: PolicyRule, cutoff: datetime | None, cfg: AppConfig, db: DBSession
) -> list[dict]:
    roots = _configured_roots(cfg)
    candidates: list[dict] = []
    for rec in db.query(Reconstruction).filter(Reconstruction.status == "complete").all():
        if not rec.completed_at:
            continue
        age = _age_from_dt(rec.completed_at)
        if _too_young(rule, cutoff, age):
            continue
        for field in _ARTIFACT_PATH_FIELDS:
            candidate = _artifact_candidate(rule, rec, field, age, roots)
            if candidate is not None:
                candidates.append(candidate)
    return candidates


_DISCOVERERS = {
    "raw_frames": _raw_frame_candidates,
    "colmap_intermediates": _colmap_candidates,
    "reconstruction_artifacts": _reconstruction_artifact_candidates,
}


def _discover_candidates(
    rule: PolicyRule,
    cfg: AppConfig,
    db: DBSession,
) -> list[dict]:
    """Return a list of candidate items with path, bytes, reason, action."""
    return _DISCOVERERS[rule.target](rule, _make_cutoff(rule), cfg, db)


def _photos_in_use(db: DBSession, session_id: int) -> bool:
    """True while a queued or running reconstruction, merged ones included, reads them."""
    return (
        db.query(ReconstructionFrame.image_id)
        .join(Image, Image.id == ReconstructionFrame.image_id)
        .join(Reconstruction, Reconstruction.id == ReconstructionFrame.reconstruction_id)
        .filter(
            Image.session_id == session_id,
            Reconstruction.status.in_(LIVE_RECONSTRUCTION_STATUSES),
        )
        .first()
        is not None
    )


def _paths_inside(db: DBSession, folder: Path) -> list[tuple[object, str, Path]]:
    """Every session folder and image path at or under *folder*, relative to it."""
    found = []
    for model, column in ((SessionModel, "folder_path"), (Image, "filepath")):
        attribute = getattr(model, column)
        for row in db.query(model).filter(attribute.contains(folder.name, autoescape=True)):
            path = Path(getattr(row, column))
            # Resolve the parent only, so a photo that is itself a link stays where it is.
            path = path.parent.resolve() / path.name
            if path.is_relative_to(folder):
                found.append((row, column, path.relative_to(folder)))
    return found


def _relink_workspaces(cfg: AppConfig, old: Path, new: Path) -> None:
    """Point COLMAP workspace links at photos that moved from *old* to *new*."""
    for link in (Path(cfg.data_dir) / "colmap").glob("*/images/*"):
        try:
            if not link.is_symlink():
                continue
            target = Path(os.readlink(link))
            if target.is_relative_to(old):
                link.unlink()
                link.symlink_to(new / target.relative_to(old))
        except OSError:
            logger.warning("Could not update workspace link %s", link, exc_info=True)


def _clear_db_reference(db: DBSession, cand: dict) -> bool:
    """Null the Reconstruction column whose artifact this policy just swept.

    Returns True when a row was modified, so the caller knows to commit.
    """
    rec_id = cand.get("rec_id")
    field = cand.get("field")
    if rec_id is None or field is None:
        return False
    rec = db.query(Reconstruction).filter(Reconstruction.id == rec_id).first()
    if rec is None or getattr(rec, field, None) is None:
        return False
    setattr(rec, field, None)
    if field == "splat_path":
        # The primary artifact is gone; the row must stop looking loadable.
        rec.status = "archived"
    return True


def _manifest_path(cfg: AppConfig) -> Path:
    return _archive_root(cfg) / "manifest.jsonl"


def _write_archive_manifest(entry: dict, cfg: AppConfig) -> None:
    """Append one archive destination to the manifest so it stays recoverable."""
    manifest = _manifest_path(cfg)
    manifest.parent.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(UTC).isoformat()
    with manifest.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"archived_at": stamp, **entry}) + "\n")


# ---- Deletes the database has not heard about ------------------------------


def _unrecorded_path(cfg: AppConfig) -> Path:
    return _archive_root(cfg) / "unrecorded.jsonl"


def _record_delete(db: DBSession, cand: dict, *, log_photos: bool) -> bool:
    """Drop the database's reference to a file that is gone. False if it could not be saved.

    A False leaves the session rolled back and usable for the next candidate.
    """
    try:
        changed = _clear_db_reference(db, cand)
        if log_photos and cand.get("session_id") is not None:
            db.add(
                SessionLogEntry(
                    session_id=cand["session_id"],
                    event_type="raw_frames_deleted",
                    message="Storage cleanup deleted the original photos to free disk space",
                )
            )
            changed = True
        if changed:
            db.commit()
    except SQLAlchemyError:
        db.rollback()
        logger.warning(
            "%s is deleted but the database could not be updated", cand["path"], exc_info=True
        )
        return False
    return True


def _write_unrecorded(cfg: AppConfig, entries: list[dict]) -> None:
    """Keep *entries* for the next run to record."""
    path = _unrecorded_path(cfg)
    try:
        if not entries:
            path.unlink(missing_ok=True)
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        staged = path.with_suffix(".tmp")
        staged.write_text("".join(json.dumps(e) + "\n" for e in entries), encoding="utf-8")
        os.replace(staged, path)
    except OSError:
        logger.warning("Could not save the list of unrecorded deletes", exc_info=True)


def _read_unrecorded(cfg: AppConfig) -> list[dict]:
    try:
        lines = _unrecorded_path(cfg).read_text(encoding="utf-8").splitlines()
        return [json.loads(line) for line in lines]
    except FileNotFoundError:
        return []
    except (OSError, ValueError):
        logger.warning("Could not read the list of unrecorded deletes", exc_info=True)
        return []


def _still_refers_to(db: DBSession, entry: dict) -> bool:
    """False once the column has moved on to another artifact."""
    if entry.get("rec_id") is None:
        return True
    rec = db.query(Reconstruction).filter(Reconstruction.id == entry["rec_id"]).first()
    raw = None if rec is None else getattr(rec, entry["field"], None)
    return raw is not None and str(Path(raw).resolve()) == entry["path"]


def _repair_unrecorded(db: DBSession, cfg: AppConfig) -> None:
    """Record the deletes an earlier run could not."""
    pending = _read_unrecorded(cfg)
    if not pending:
        return
    left = [
        entry
        for entry in pending
        # A path that exists again holds something new, which must keep its reference.
        if not Path(entry["path"]).exists()
        and _still_refers_to(db, entry)
        and not _record_delete(db, entry, log_photos=entry["log_photos"])
    ]
    _write_unrecorded(cfg, left)


def _note_delete(
    db: DBSession, cfg: AppConfig, cand: dict, executed: dict, *, log_photos: bool
) -> None:
    """List a deleted file once, and remember it if the database would not take it."""
    executed["removed"].append(cand["path"])
    if _record_delete(db, cand, log_photos=log_photos):
        return
    executed["unrecorded"].append(cand["path"])
    keep = {k: cand[k] for k in ("path", "rec_id", "field", "session_id") if k in cand}
    _write_unrecorded(cfg, [*_read_unrecorded(cfg), {**keep, "log_photos": log_photos}])


# ---- Orphaned browser uploads ----------------------------------------------


def _upload_still_in_flight(folder: Path) -> bool:
    """True if the upload's manifest does not show a session yet, or cannot be read.

    /complete moves the folder here before it commits the session row, and records
    the session id in the manifest only afterwards.
    """
    try:
        manifest = json.loads((folder / ".upload.json").read_text())
        return manifest.get("session_id") is None
    except FileNotFoundError:
        return False  # the manifest moves with the folder, so none is coming
    except (OSError, ValueError, AttributeError):
        return True


def list_orphaned_uploads(db: DBSession, cfg: AppConfig) -> list[Path]:
    """Browser-upload folders no session or image references. Report only (#1008)."""
    root = Path(cfg.imports_dir) / "browser_imports"
    if not root.is_dir():
        return []
    orphans = []
    for child in sorted(root.iterdir()):
        owned = owned_upload_dir(child, cfg)
        # Manifest first, database second: an upload finishing in between is then
        # either still in flight here or already committed for the query.
        if owned is None or _upload_still_in_flight(owned):
            continue
        # Two table scans per folder, behind the summary's 30s cache;
        # collect the ids in one pass if libraries ever make that slow.
        if not upload_is_referenced(owned.name, db):
            orphans.append(owned)
    return orphans


# ---- Disk-pressure check ----------------------------------------------------


def _disk_usage_pct(path: str) -> float:
    """Return disk usage percentage for the filesystem containing *path*."""
    usage = shutil.disk_usage(path)
    return (usage.used / usage.total) * 100.0


# ---- Apply / dry-run --------------------------------------------------------


def _parse_rules(rules: list[dict]) -> list[PolicyRule] | str:
    """The validated rules, or the error message for the first bad one."""
    parsed: list[PolicyRule] = []
    for r in rules:
        target = r.get("target", "")
        if target not in _DISCOVERERS:
            return f"Unknown target: {target}"
        age_days = r.get("age_days")
        disk_pct = r.get("disk_pct")
        try:
            parsed.append(
                PolicyRule(
                    target=target,
                    age_days=int(age_days) if age_days is not None else None,
                    disk_pct=float(disk_pct) if disk_pct is not None else None,
                )
            )
        except (ValueError, TypeError):
            return "Invalid storage-policy rule"
    return parsed


def _collect_candidates(rules: list[PolicyRule], cfg: AppConfig, db: DBSession) -> list[dict]:
    candidates: list[dict] = []
    for rule in rules:
        if rule.disk_pct is not None:
            usage = _disk_usage_pct(cfg.data_dir)
            if usage < rule.disk_pct:
                continue
            # No age_days to force: with it left None the cutoff is None and
            # every age filter below short-circuits, so all items qualify.

        candidates.extend(_discover_candidates(rule, cfg, db))
    protected = database_files()
    return [c for c in candidates if not protects_database(Path(c["path"]), protected)]


def _archive_candidate(
    cand: dict, path: Path, resolved: Path, cfg: AppConfig, db: DBSession
) -> dict:
    """Move one candidate into the archive, list it and update its rows, or do neither.

    Returns its manifest entry. The manifest comes before the commit: a line for a
    move that was undone is harmless, a moved file nobody lists is not.
    """
    session_id = cand.get("session_id")
    destination = _archive_destination(path, cfg)
    destination.parent.mkdir(parents=True, exist_ok=True)
    entry = {
        "path": str(resolved),
        "archive_path": str(destination),
    }
    if cand.get("rec_id") is not None:
        entry["reconstruction_id"] = cand["rec_id"]
        entry["field"] = cand["field"]
    rows = [] if session_id is None else _paths_inside(db, resolved)
    shutil.move(str(resolved), str(destination))
    try:
        _write_archive_manifest(entry, cfg)
        for row, column, relative in rows:
            setattr(row, column, str(destination / relative))
        if session_id is not None:
            db.add(
                SessionLogEntry(
                    session_id=session_id,
                    event_type="raw_frames_archived",
                    message=f"Storage cleanup moved the original photos to {destination}",
                )
            )
        _clear_db_reference(db, cand)
        db.commit()
    except (OSError, SQLAlchemyError):
        db.rollback()
        shutil.move(str(destination), str(resolved))
        raise
    if session_id is not None:
        _relink_workspaces(cfg, resolved, destination)
    return entry


def _sweep_candidate(
    cand: dict, cfg: AppConfig, db: DBSession, roots: tuple[Path, ...], executed: dict
) -> None:
    """Archive or delete one candidate, then drop the database's reference to it."""
    p = Path(cand["path"])
    failed = executed["failed"]
    if not p.exists():
        _note_delete(db, cfg, cand, executed, log_photos=False)
        return
    try:
        resolved = p.resolve()
    except OSError:
        failed.append({"path": cand["path"], "reason": "resolve error"})
        return
    if not _is_relative_to_any(resolved, roots):
        failed.append({"path": str(resolved), "reason": "outside storage roots"})
        return
    if protects_database(resolved, database_files()):
        failed.append({"path": str(resolved), "reason": "protected application database"})
        return
    try:
        if cand.get("action") == "archive":
            executed["archived"].append(_archive_candidate(cand, p, resolved, cfg, db))
            return
        if p.is_dir():
            shutil.rmtree(p)
        else:
            p.unlink()
    except (OSError, ValueError, SQLAlchemyError):
        logger.warning("Storage cleanup failed for %s", resolved, exc_info=True)
        failed.append({"path": str(resolved), "reason": "operation failed"})
        return
    # Saved one by one, so a later failure cannot undo it.
    _note_delete(db, cfg, {**cand, "path": str(resolved)}, executed, log_photos=True)


def _execute_candidates(candidates: list[dict], cfg: AppConfig, db: DBSession) -> dict:
    executed: dict = {"removed": [], "archived": [], "failed": [], "unrecorded": []}
    roots = _configured_roots(cfg)

    _repair_unrecorded(db, cfg)
    for cand in candidates:
        _sweep_candidate(cand, cfg, db, roots, executed)

    executed["manifest"] = str(_manifest_path(cfg)) if executed["archived"] else None
    return executed


def apply_policy(
    rules: list[dict],
    *,
    execute: bool = False,
    preview_id: str | None = None,
    cfg: AppConfig | None = None,
    db: DBSession | None = None,
) -> dict:
    """Apply (or dry-run) storage lifecycle rules.

    *rules*: list of dicts with keys ``target`` (str), ``age_days`` (int|None),
    ``disk_pct`` (float|None).  ``cfg`` and ``db`` are injected; callers that
    don't pass them must ensure the global config/DB are accessible.

    Returns a dict with ``mode``, ``candidates`` list, and ``summary``.
    """
    if cfg is None:
        from backend.core.config import get_config  # noqa: PLC0415

        cfg = get_config()

    parsed_rules = _parse_rules(rules)
    if isinstance(parsed_rules, str):
        return {"error": parsed_rules}

    if db is None and execute:
        return {"error": "db session required for execute mode"}
    candidates = [] if db is None else _collect_candidates(parsed_rules, cfg, db)

    current_id = hashlib.sha256(json.dumps(candidates, sort_keys=True).encode()).hexdigest()
    if execute and preview_id is not None and preview_id != current_id:
        return {"error": "Cleanup candidates changed. Run a new dry run before confirming."}

    actions: dict[str, int] = {}
    for c in candidates:
        actions[c["action"]] = actions.get(c["action"], 0) + 1

    result: dict = {
        "mode": "execute" if execute else "dry-run",
        "preview_id": current_id,
        "candidates": candidates,
        "summary": {
            "total_items": len(candidates),
            "total_bytes": sum(c["bytes"] for c in candidates),
            "actions": actions,
        },
    }

    if execute:
        executed = _execute_candidates(candidates, cfg, db)
        result["executed"] = executed
        result["summary"]["removed_items"] = len(executed["removed"])
        result["summary"]["archived_items"] = len(executed["archived"])
        result["summary"]["failed_items"] = len(executed["failed"])

    return result
