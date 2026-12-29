from __future__ import annotations

import logging
import os
import stat
import time
from collections.abc import Callable
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_backup_config, get_config
from ..core.paths import confine_path
from ..db.database import get_db
from ..response_schemas import BackupScheduleStatus, PolicyResult, StorageFileList, StorageStats
from ..services.storage_lifecycle import database_files, list_orphaned_uploads, protects_database
from ..services.storage_summary_cache import _cache, invalidate_storage_summary_cache

router = APIRouter(prefix="/storage", tags=["storage"])
logger = logging.getLogger(__name__)
_CACHE_TTL = 30.0


def _dir_size(
    path: Path,
    suffixes: set[str] | None = None,
    on_error: Callable[[OSError], None] | None = None,
) -> int:
    """Add up the regular files under *path*, skipping what cannot be read."""

    def failed(exc: OSError) -> None:
        # A file deleted while we walk is not a problem to report.
        if on_error and not isinstance(exc, FileNotFoundError):
            on_error(exc)

    total = 0
    for root, _dirs, files in os.walk(path, onerror=failed):
        for name in files:
            file = os.path.join(root, name)
            if suffixes and os.path.splitext(name)[1].lower() not in suffixes:
                continue
            try:
                info = os.stat(file)
            except OSError as exc:
                failed(exc)
            else:
                total += info.st_size if stat.S_ISREG(info.st_mode) else 0
    return total


def _compute_summary(db: DBSession) -> dict:
    cfg = get_config()
    errors: dict[str, str] = {}

    def measure(name: str, root: Path, suffixes: set[str] | None = None) -> int:
        def record(exc: OSError) -> None:
            # Report the category and its first folder only: no server paths.
            parts = Path(exc.filename or root).relative_to(root).parts
            location = "/".join([name, *parts[:1]])
            if location not in errors:
                errors[location] = exc.strerror or "Could not be read"
                logger.warning("Could not measure %s", exc.filename, exc_info=exc)

        return _dir_size(root, suffixes, record)

    processed = Path(cfg.processed_dir)
    by_type = {
        "imports": measure("imports", Path(cfg.imports_dir)),
        "processed": measure("processed", processed),
        "exports": measure("exports", Path(cfg.exports_dir)),
        # Only DB, config and log files count for the data directory.
        "data": measure("data", Path(cfg.data_dir), {".db", ".yaml", ".yml", ".json", ".log"}),
    }
    # Uses the same cache TTL as the top-level summary; cache is invalidated
    # on delete / import completion.
    try:
        folders = sorted(path for path in processed.iterdir() if path.is_dir())
    except OSError:  # missing, or unreadable and already recorded by the walk above
        folders = []
    # Already counted in by_type["imports"]; reported so they can be reclaimed (#1008).
    orphans = list_orphaned_uploads(db, cfg)
    return {
        "total_bytes": sum(by_type.values()),
        "by_type": by_type,
        "by_session": [{"session_id": path.name, "bytes": _dir_size(path)} for path in folders],
        "orphaned_uploads": {"count": len(orphans), "bytes": sum(map(_dir_size, orphans))},
        "errors": [{"location": key, "error": value} for key, value in errors.items()],
    }


VALID_DIRECTORIES = {"imports", "processed", "exports"}


def _invalid_directory_error() -> HTTPException:
    return HTTPException(
        status_code=422,
        detail=f"directory must be one of {sorted(VALID_DIRECTORIES)}",
    )


def _storage_base(directory: str) -> Path:
    if directory == "data":
        raise HTTPException(status_code=422, detail="Data is reserved for the application database")
    if directory not in VALID_DIRECTORIES:
        raise _invalid_directory_error()

    cfg = get_config()
    if directory == "imports":
        return Path(cfg.imports_dir).resolve()
    if directory == "processed":
        return Path(cfg.processed_dir).resolve()
    return Path(cfg.exports_dir).resolve()


def _validate_filename(filename: str) -> None:
    posix_path = PurePosixPath(filename)
    windows_path = PureWindowsPath(filename)
    if (
        not filename
        or ":" in filename
        or posix_path.is_absolute()
        or windows_path.is_absolute()
        or posix_path.name != filename
        or windows_path.name != filename
        or any(part in ("", ".", "..") for part in posix_path.parts)
        or any(part in ("", ".", "..") for part in windows_path.parts)
    ):
        raise HTTPException(status_code=400, detail="Invalid filename")


@router.get("/files", responses={200: {"model": StorageFileList}})
def list_files(directory: str = Query("imports")):
    base = _storage_base(directory)
    if not base.exists():
        return {"directory": directory, "files": []}
    protected = database_files()
    files = []
    for f in sorted(base.iterdir()):
        if f.is_file() and not protects_database(f.resolve(), protected):
            stat = f.stat()
            files.append(
                {
                    "name": f.name,
                    "path": str(f),
                    "size_bytes": stat.st_size,
                    "modified": stat.st_mtime,
                }
            )
    return {"directory": directory, "files": files}


@router.delete("/file")
def delete_file(
    directory: str = Query(...),
    filename: str = Query(...),
):
    _validate_filename(filename)
    base = _storage_base(directory)
    if not base.exists():
        raise HTTPException(status_code=404, detail="File not found")

    base_resolved = base.resolve()
    for candidate in base.iterdir():
        if candidate.name != filename:
            continue

        try:
            resolved = confine_path(candidate, base_resolved)
        except ValueError as exc:
            raise HTTPException(
                status_code=403, detail="File must be inside storage directory"
            ) from exc
        if not resolved.is_file():
            raise HTTPException(status_code=400, detail="Path is not a file")
        if protects_database(resolved, database_files()):
            raise HTTPException(
                status_code=403, detail="Application database and SQLite files are protected"
            )
        resolved.unlink()
        invalidate_storage_summary_cache()
        return {"deleted": str(resolved)}

    raise HTTPException(status_code=404, detail="File not found")


@router.get("/summary", responses={200: {"model": StorageStats}})
def get_storage_summary(db: DBSession = Depends(get_db)):
    now = time.monotonic()
    if _cache["data"] is None or now - _cache["ts"] > _CACHE_TTL:
        _cache["data"] = _compute_summary(db)
        _cache["ts"] = now
    return _cache["data"]


class PolicyRuleInput(BaseModel):
    target: str  # "raw_frames" | "colmap_intermediates" | "reconstruction_artifacts"
    age_days: int | None = None
    disk_pct: float | None = None


class ApplyPolicyRequest(BaseModel):
    rules: list[PolicyRuleInput]
    execute: bool = False
    preview_id: str | None = None


class BackupRequest(BaseModel):
    destination: Literal["local", "rclone"]
    local_destination: str | None = None
    artifacts: list[Literal["imports", "processed", "exports"]] = Field(
        default_factory=lambda: ["processed", "exports"]
    )


@router.post("/apply-policy", responses={200: {"model": PolicyResult}})
def apply_storage_policy(body: ApplyPolicyRequest):
    """Preview or execute storage lifecycle rules.

    **Dry-run** (default, ``execute=false``): returns a side-effect-free
    listing of every candidate file/directory with ``path``, ``bytes``,
    ``reason``, and ``action``.

    **Execute** (``execute=true``): pass the dry run’s ``preview_id`` to reject changes
    to the candidates before performing the actions. Only paths inside
    the configured storage roots (imports_dir, processed_dir, exports_dir,
    data_dir) are ever touched. Prefers delete for COLMAP intermediates,
    archive for raw frames and reconstruction artifacts when age-based.
    """
    from ..db.database import SessionLocal
    from ..services.storage_lifecycle import apply_policy

    rules = [r.model_dump() for r in body.rules]
    db = SessionLocal()
    try:
        result = apply_policy(rules, execute=body.execute, preview_id=body.preview_id, db=db)
    finally:
        db.close()
    if "error" in result:
        raise HTTPException(status_code=422, detail=result["error"])
    return result


@router.post("/backup")
def create_artifact_backup(body: BackupRequest):
    """Create a versioned, additive snapshot at a configured backup destination."""
    from ..services.artifact_backup import BackupError, create_backup

    try:
        return create_backup(
            destination=body.destination,
            local_destination=body.local_destination,
            artifacts=body.artifacts,
            cfg=get_config(),
            config_path=Path("config.yaml"),
            backup_config=get_backup_config(),
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except BackupError as exc:
        raise HTTPException(status_code=502, detail="Backup could not be completed") from exc


@router.get("/backup-schedule", responses={200: {"model": BackupScheduleStatus}})
def get_backup_schedule_status(request: Request):
    """Return the safe operational state of the configured daily backup."""
    scheduler = getattr(request.app.state, "backup_scheduler", None)
    if scheduler is None:
        return {
            "enabled": False,
            "target": None,
            "daily_at": None,
            "running": False,
            "last_run": None,
            "next_run": None,
            "result": None,
        }
    return scheduler.status()
