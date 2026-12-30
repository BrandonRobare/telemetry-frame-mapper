from __future__ import annotations

import datetime
import json
import logging
import re
import uuid
import zipfile
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import text
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_config
from ..core.paths import confine_path
from ..db.database import SessionLocal, get_db
from ..db.models import Image, Project, Reconstruction
from ..db.models import Session as SessionModel
from ..db.session_search import install_session_search_schema
from ..response_schemas import SessionProgress
from ..services import session_list
from ..services.artifact_cleanup import (
    remove_artifacts,
    remove_browser_upload,
    session_artifact_paths,
)
from ..services.delete_guard import DeleteBlocked, commit_delete, refuse_if_compared
from ..services.ingest_orchestrator import get_progress, start_import
from ..services.preflight_quality import build_quick_report
from ..services.reconstruction.pipeline import cancel_reconstruction
from ..services.tesla.guard import refuse_tesla_session
from ..services.tesla.store import finished_jobs, refuse_if_inspecting

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/sessions", tags=["sessions"])

# Tags are short organizational labels ("roof", "north-field"); cap the length so
# they stay chip-sized in the UI and cheap to filter on.
MAX_TAG_LENGTH = 40


class SessionOut(BaseModel):
    id: int
    name: str
    folder_path: str | None
    imported_at: datetime.datetime | None
    photo_count: int
    usable_count: int
    project_id: int | None = None
    tags: list[str] = []
    notes: str | None = None
    source: Literal["drone", "tesla"] = "drone"

    model_config = {"from_attributes": True}

    @field_validator("tags", mode="before")
    @classmethod
    def parse_tags(cls, v: object) -> list[str]:
        """The DB stores tags as a JSON string in a Text column; decode for the API."""
        if v is None:
            return []
        if isinstance(v, str):
            return json.loads(v)
        return v  # type: ignore[return-value]


class SessionListOut(SessionOut):
    state: session_list.SessionState
    picture: str | None  # an address: the newest scene's picture, else the first usable photo
    taken_at: datetime.datetime | None  # when that photo was taken, without a zone if unknown


def with_details(db: DBSession, sessions: list[SessionModel]) -> list[SessionListOut]:
    details = session_list.details(db, sessions)
    return [
        SessionListOut(**SessionOut.model_validate(s).model_dump(), **vars(details[s.id]))
        for s in sessions
    ]


class SessionPatch(BaseModel):
    """PATCH body — omitted (None) fields are left unchanged.

    ``tags`` replaces the whole list; ``notes: ""`` clears the notes.
    """

    tags: list[str] | None = None
    notes: str | None = None

    @field_validator("tags")
    @classmethod
    def normalize_tags(cls, v: list[str] | None) -> list[str] | None:
        return _normalize_tags(v)


def _normalize_tags(tags: list[str] | None) -> list[str] | None:
    if tags is None:
        return None
    cleaned: list[str] = []
    for tag in tags:
        stripped = tag.strip()
        if not stripped:
            continue
        if len(stripped) > MAX_TAG_LENGTH:
            raise ValueError(f"tag must be at most {MAX_TAG_LENGTH} characters: {stripped!r}")
        if stripped not in cleaned:
            cleaned.append(stripped)
    return cleaned


SearchSource = Literal["session", "log", "defect"]


class SessionSearchMatchOut(BaseModel):
    source: SearchSource
    snippet: str


class SessionSearchOut(SessionOut):
    matches: list[SessionSearchMatchOut]


class DeleteOut(BaseModel):
    ok: bool


BulkOperation = Literal["archive", "assign_project", "replace_tags", "add_tags", "delete"]


class BulkSessionRequest(BaseModel):
    """Apply one small, explicit operation to several sessions.

    Missing session rows are reported per ID so a stale picker selection cannot
    hide work completed for the other selected sessions.
    """

    session_ids: list[int] = Field(min_length=1, max_length=100)
    operation: BulkOperation
    project_id: int | None = Field(default=None, gt=0)
    tags: list[str] | None = None
    confirm: str | None = None

    @field_validator("session_ids")
    @classmethod
    def validate_session_ids(cls, session_ids: list[int]) -> list[int]:
        if any(session_id <= 0 for session_id in session_ids):
            raise ValueError("session_ids must contain positive integers")
        if len(set(session_ids)) != len(session_ids):
            raise ValueError("session_ids must not contain duplicates")
        return session_ids

    @field_validator("tags")
    @classmethod
    def normalize_bulk_tags(cls, tags: list[str] | None) -> list[str] | None:
        return _normalize_tags(tags)

    @model_validator(mode="after")
    def validate_operation_fields(self) -> BulkSessionRequest:
        if self.operation == "assign_project" and self.project_id is None:
            raise ValueError("project_id is required when assigning a project")
        if self.operation in ("replace_tags", "add_tags") and self.tags is None:
            raise ValueError("tags are required for tag operations")
        if self.operation == "delete" and self.confirm != "DELETE":
            raise ValueError('delete requires confirm: "DELETE"')
        return self


class BulkSessionOutcome(BaseModel):
    session_id: int
    ok: bool
    error: str | None = None
    bundle_path: str | None = None


class BulkSessionResponse(BaseModel):
    operation: BulkOperation
    outcomes: list[BulkSessionOutcome]


@router.get("/", response_model=list[SessionListOut])
def list_sessions(db: DBSession = Depends(get_db)):
    return with_details(db, db.query(SessionModel).order_by(SessionModel.imported_at.desc()).all())


def _ensure_session_search_schema(db: DBSession) -> None:
    """Cover fresh metadata-only SQLite databases used by local development and tests."""
    if db.get_bind().dialect.name != "sqlite":
        raise HTTPException(
            status_code=501,
            detail=(
                "Cross-session search requires SQLite FTS5; PostgreSQL search is not implemented."
            ),
        )
    present = db.execute(text("""
        SELECT count(*) FROM sqlite_master
        WHERE type IN ('table', 'trigger')
          AND name IN ('session_search', 'session_search_sessions_ai')
    """)).scalar_one()
    if present == 2:
        return
    install_session_search_schema(db.connection())
    db.commit()


def _fts_query(query: str) -> str:
    terms = re.findall(r"\w+", query, flags=re.UNICODE)
    if not terms:
        raise HTTPException(status_code=422, detail="Search query must include letters or numbers")
    return " AND ".join(f'"{term}"*' for term in terms)  # each word may be half typed


@router.get(
    "/search",
    response_model=list[SessionSearchOut],
    responses={501: {"description": "Available only for SQLite databases with FTS5."}},
)
def search_sessions(
    q: str = Query(min_length=1, max_length=100),
    source: SearchSource | None = None,
    limit: int = Query(default=20, ge=1, le=1000),
    db: DBSession = Depends(get_db),
):
    """Search session metadata, timeline messages, and defects with SQLite FTS5.

    ``limit`` counts sessions. Each comes with its two best matches, so that one with
    thousands of log lines leaves room for the others.
    """
    _ensure_session_search_schema(db)
    rows = db.execute(
        text("""
            WITH found AS MATERIALIZED (
              SELECT rowid AS entry, session_id, source,
                snippet(session_search, 3, '', '', '…', 14) AS snippet,
                bm25(session_search, 2.0, 0.0, 0.0, 1.0) AS score
              FROM session_search
              WHERE session_search MATCH :query
                AND (:source IS NULL OR source = :source)
            ), placed AS (
              SELECT *, min(score) OVER (PARTITION BY session_id) AS best,
                row_number() OVER (PARTITION BY session_id ORDER BY score, entry) AS place
              FROM found
            )
            SELECT session_id, source, snippet FROM placed
            WHERE place <= 2
            ORDER BY best, session_id, place
            LIMIT :row_limit
        """),
        {"query": _fts_query(q), "source": source, "row_limit": limit * 2},
    ).mappings().all()
    matches_by_session: dict[int, list[SessionSearchMatchOut]] = {}
    for row in rows:
        session_id = int(row["session_id"])
        matches_by_session.setdefault(session_id, []).append(
            SessionSearchMatchOut(source=row["source"], snippet=row["snippet"])
        )

    session_ids = list(matches_by_session)[:limit]
    if not session_ids:
        return []
    sessions = db.query(SessionModel).filter(SessionModel.id.in_(session_ids)).all()
    by_id = {session.id: session for session in sessions}
    return [
        SessionSearchOut(
            **SessionOut.model_validate(by_id[session_id]).model_dump(),
            matches=matches_by_session[session_id],
        )
        for session_id in session_ids
        if session_id in by_id
    ]


@router.get("/{session_id}", response_model=SessionOut)
def get_session(session_id: int, db: DBSession = Depends(get_db)):
    s = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not s:
        raise HTTPException(status_code=404, detail="Session not found")
    return s


@router.patch("/{session_id}", response_model=SessionOut)
def patch_session(session_id: int, body: SessionPatch, db: DBSession = Depends(get_db)):
    """Update field-organization metadata (tags, operator notes) on a session."""
    s = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not s:
        raise HTTPException(status_code=404, detail="Session not found")
    if body.tags is not None:
        s.tags = json.dumps(body.tags) if body.tags else None
    if body.notes is not None:
        s.notes = body.notes.strip() or None
    db.commit()
    db.refresh(s)
    return s


def _stage_session_delete(s: SessionModel, db: DBSession) -> Callable[[], object]:
    """Stage one session's delete in ``db``; return the file cleanup to run after commit.

    Raises DeleteBlocked, before cancelling or deleting anything, when a comparison
    uses the session. The caller commits first and removes files second (#945), so a
    refused commit leaves every row pointing at files that still exist.
    """
    refuse_if_inspecting(db, [s.id])
    reconstructions = db.query(Reconstruction).filter(Reconstruction.session_id == s.id).all()
    refuse_if_compared(
        db,
        f"Session {s.id}",
        session_ids=[s.id],
        reconstruction_ids=[rec.id for rec in reconstructions],
    )
    images = db.query(Image).filter(Image.session_id == s.id).all()
    cfg = get_config()
    # Read the paths now: the rows are gone, and their attributes with them, after commit.
    paths = session_artifact_paths(s.id, images, reconstructions, cfg)
    for rec in reconstructions:
        cancel_reconstruction(rec.id)
    folder_path = s.folder_path
    # SQLite gives the number to a later session, which must not get these as its own.
    for job in finished_jobs(db, s.id):
        db.delete(job)
    db.delete(s)

    def remove_files() -> None:
        remove_artifacts(paths, cfg)
        remove_browser_upload(folder_path, db, cfg)

    return remove_files


@router.post("/bulk", response_model=BulkSessionResponse)
def bulk_sessions(body: BulkSessionRequest, db: DBSession = Depends(get_db)):
    """Apply a single organization/archive/delete operation per selected session.

    Each session is committed independently. One stale ID or filesystem failure
    therefore reports an outcome without rolling back successful peers.
    """
    if body.operation == "assign_project":
        project = db.query(Project).filter(Project.id == body.project_id).first()
        if project is None:
            raise HTTPException(status_code=404, detail="Project not found")

    outcomes: list[BulkSessionOutcome] = []
    for session_id in body.session_ids:
        s = db.query(SessionModel).filter(SessionModel.id == session_id).first()
        if s is None:
            outcomes.append(
                BulkSessionOutcome(session_id=session_id, ok=False, error="Session not found")
            )
            continue
        try:
            if body.operation == "archive":
                from ..services.session_bundle import build_session_archive

                refuse_tesla_session(s)
                zip_path = Path(get_config().exports_dir) / f"session_{int(s.id)}_archive.zip"
                archive = build_session_archive(zip_path, s, db)
                outcomes.append(
                    BulkSessionOutcome(
                        session_id=session_id, ok=True, bundle_path=archive["bundle_path"]
                    )
                )
                continue
            if body.operation == "assign_project":
                s.project_id = body.project_id
            elif body.operation == "replace_tags":
                s.tags = json.dumps(body.tags) if body.tags else None
            elif body.operation == "add_tags":
                current_tags = SessionOut.model_validate(s).tags
                merged_tags = current_tags + [
                    tag for tag in body.tags or [] if tag not in current_tags
                ]
                s.tags = json.dumps(merged_tags) if merged_tags else None
            elif body.operation == "delete":
                remove_files = _stage_session_delete(s, db)
                commit_delete(db, f"Session {session_id}")
                remove_files()
                outcomes.append(BulkSessionOutcome(session_id=session_id, ok=True))
                continue
            db.commit()
            outcomes.append(BulkSessionOutcome(session_id=session_id, ok=True))
        except HTTPException as exc:
            db.rollback()
            outcomes.append(
                BulkSessionOutcome(session_id=session_id, ok=False, error=str(exc.detail))
            )
        except DeleteBlocked as blocked:
            db.rollback()
            outcomes.append(
                BulkSessionOutcome(session_id=session_id, ok=False, error=blocked.message)
            )
        except Exception:
            db.rollback()
            # Exception text can carry server paths and internals: log it under a
            # correlation id and give the client only that id.
            error_id = uuid.uuid4().hex[:12]
            logger.exception(
                "Bulk %s failed for session %s (error id %s)",
                body.operation,
                session_id,
                error_id,
            )
            outcomes.append(
                BulkSessionOutcome(
                    session_id=session_id,
                    ok=False,
                    error=(
                        f"Bulk {body.operation} failed; see the server log for error id {error_id}"
                    ),
                )
            )
    return BulkSessionResponse(operation=body.operation, outcomes=outcomes)


@router.delete("/{session_id}", response_model=DeleteOut)
def delete_session(session_id: int, db: DBSession = Depends(get_db)):
    s = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not s:
        raise HTTPException(status_code=404, detail="Session not found")
    try:
        remove_files = _stage_session_delete(s, db)
    except DeleteBlocked as blocked:
        return blocked.response()
    commit_delete(db, f"Session {session_id}")
    remove_files()
    return {"ok": True}


class ImportRequest(BaseModel):
    folder_path: str
    name: str
    project_id: int | None = Field(default=None, gt=0)


@router.post("/import", response_model=SessionOut)
def import_session(req: ImportRequest, db: DBSession = Depends(get_db)):
    cfg = get_config()
    imports_root = Path(cfg.imports_dir).resolve()
    raw = req.folder_path.strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Folder path must not be empty")
    user_path = PurePosixPath(raw.replace("\\", "/"))
    if user_path.is_absolute():
        raise HTTPException(status_code=400, detail="Folder path must be relative")
    if any(part in ("", ".", "..") for part in user_path.parts):
        raise HTTPException(status_code=400, detail="Folder path contains invalid segments")
    try:
        folder = confine_path(imports_root.joinpath(*user_path.parts), imports_root)
    except ValueError as exc:
        raise HTTPException(
            status_code=400, detail="Folder must be inside the imports directory"
        ) from exc
    if not folder.is_dir():
        raise HTTPException(status_code=400, detail=f"Folder not found: {raw}")
    if req.project_id is not None and db.get(Project, req.project_id) is None:
        raise HTTPException(status_code=404, detail="Project not found")
    s = SessionModel(
        name=req.name,
        folder_path=str(folder),
        imported_at=datetime.datetime.now(datetime.UTC),
        photo_count=0,
        usable_count=0,
        project_id=req.project_id,
    )
    db.add(s)
    db.commit()
    db.refresh(s)
    start_import(s.id, folder, SessionLocal)
    return s


@router.get("/{session_id}/progress", responses={200: {"model": SessionProgress}})
def session_progress(session_id: int):
    return get_progress(session_id)


class QuickReportOut(BaseModel):
    session_id: int
    total_frames: int
    usable_frames: int
    blurry_frames: int
    safe_to_reconstruct: str
    recommended_action: str
    warnings: list[str]
    gps_completeness_pct: float
    timestamp_completeness_pct: float
    blur_pct: float
    exposure_issue_pct: float
    estimated_overlap_pct: float | None
    lighting_inconsistent: bool = False
    lighting_p10_p90_spread: float | None = None


@router.get("/{session_id}/quick-report", response_model=QuickReportOut)
def get_quick_report(session_id: int, db: DBSession = Depends(get_db)):
    s = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not s:
        raise HTTPException(status_code=404, detail="Session not found")
    try:
        report = build_quick_report(session_id, db)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    return QuickReportOut(
        session_id=report["session_id"],
        total_frames=report["total_frames"],
        usable_frames=report["usable_frames"],
        blurry_frames=report["blurry_frames"],
        safe_to_reconstruct=report["safe_to_reconstruct"],
        recommended_action=report["recommended_action"],
        warnings=report["warnings"],
        gps_completeness_pct=report["gps"]["completeness_pct"],
        timestamp_completeness_pct=report["timestamps"]["completeness_pct"],
        blur_pct=report["quality"]["blur_pct"],
        exposure_issue_pct=report["quality"]["dark_pct"] + report["quality"]["bright_pct"],
        estimated_overlap_pct=report["coverage"]["estimated_overlap_pct"],
        lighting_inconsistent=report["quality"]["lighting"]["inconsistent"],
        lighting_p10_p90_spread=report["quality"]["lighting"]["p10_p90_spread"],
    )


# ---- archive / restore bundle for machine moves (issue #370) ----


@router.post("/{session_id}/archive")
def archive_session(session_id: int, db: DBSession = Depends(get_db)):
    """Export a session as a portable .zip: its row, every cascaded child row, and
    any artifact files that exist on disk. Restore it elsewhere with POST /sessions/restore.
    """
    from ..services.session_bundle import build_session_archive

    s = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not s:
        raise HTTPException(status_code=404, detail="Session not found")
    zip_path = Path(get_config().exports_dir) / f"session_{int(s.id)}_archive.zip"
    return build_session_archive(zip_path, s, db)


class RestoreRequest(BaseModel):
    zip_path: str


@router.post("/restore")
def restore_session(req: RestoreRequest, db: DBSession = Depends(get_db)):
    """Restore a session archive (from POST /sessions/{id}/archive) as a brand-new
    session with fresh IDs. Never modifies or clobbers an existing session.
    """
    from ..services.session_bundle import restore_session_archive

    # Resolve and confine the untrusted path before checking or opening the archive.
    cfg = get_config()
    requested_path = Path(req.zip_path)
    for root_value in (cfg.imports_dir, cfg.exports_dir, cfg.data_dir):
        try:
            zip_path = confine_path(requested_path, Path(root_value), reject_aliases=True)
            break
        except (OSError, RuntimeError, ValueError):
            continue
    else:
        raise HTTPException(status_code=400, detail="Archive path is outside allowed directories")
    try:
        archive_exists = zip_path.is_file()
    except (OSError, RuntimeError, ValueError):
        archive_exists = False
    if not archive_exists:
        raise HTTPException(status_code=404, detail="Archive zip not found")
    try:
        return restore_session_archive(zip_path, db)
    except (
        KeyError,
        TypeError,  # Model(**data) with a manifest key that isn't a column
        ValueError,
        zipfile.BadZipFile,
        json.JSONDecodeError,
    ) as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=f"Invalid archive: {exc}") from exc
    except Exception:
        db.rollback()
        raise
