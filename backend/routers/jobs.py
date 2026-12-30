from __future__ import annotations

import json as _json

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func
from sqlalchemy.orm import Session as DBSession

from backend.db.database import get_db
from backend.db.models import Reconstruction
from backend.services.job_queue import cancel_job, get_job
from backend.services.job_queue import list_jobs as list_queue_jobs
from backend.services.reconstruction.diagnostics import sessions_left_out
from backend.services.reconstruction.paths import scene_picture

from ..response_schemas import Job, QueueEntry

router = APIRouter(prefix="/jobs", tags=["jobs"])


@router.get("/", responses={200: {"model": list[Job]}})
def list_jobs(
    skip: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    status: str | None = Query(None, min_length=1),
    session_id: int | None = None,
    db: DBSession = Depends(get_db),
):
    query = db.query(Reconstruction)
    if session_id is not None:
        query = query.filter(Reconstruction.session_id == session_id)
    if status is not None:
        query = query.filter(Reconstruction.status == status)

    # Queued runs first, then the newest. One cancelled in the queue never started.
    when = func.coalesce(Reconstruction.started_at, Reconstruction.completed_at)
    reconstructions = (
        query.order_by(when.is_(None).desc(), when.desc(), Reconstruction.id.desc())
        .offset(skip)
        .limit(limit)
        .all()
    )
    left_out = sessions_left_out(db, reconstructions)
    return [
        {
            "id": r.id,
            "type": "reconstruction",
            "session_id": r.session_id,
            "source_session_ids": (
                _json.loads(r.source_session_ids)
                if r.source_session_ids
                else None
            ),
            "sessions_left_out": left_out.get(r.id, []),
            "status": r.status,
            "preset": r.preset,
            "progress_pct": r.progress_pct,
            "step": r.step,
            "frames_used": r.frames_used,
            "started_at": r.started_at.isoformat() if r.started_at else None,
            "completed_at": r.completed_at.isoformat() if r.completed_at else None,
            "error_msg": r.error_msg,
            "effective_splat_settings": (
                _json.loads(r.effective_splat_settings)
                if r.effective_splat_settings
                else None
            ),
            "picture": scene_picture(r.id, r.thumb_path),
        }
        for r in reconstructions
    ]


@router.get("/queue", responses={200: {"model": list[QueueEntry]}})
def list_queue_entries(
    skip: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    status: str | None = Query(None, min_length=1),
    job_type: str | None = Query(None, min_length=1),
):
    """List persistent job queue entries (survives API restarts)."""
    return list_queue_jobs(skip=skip, limit=limit, status=status, job_type=job_type)


@router.get("/queue/{job_id}", responses={200: {"model": QueueEntry}})
def get_queue_entry(job_id: int):
    """Get a single job queue entry by id."""
    entry = get_job(job_id)
    if entry is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return entry


@router.post("/queue/{job_id}/cancel")
def cancel_queue_entry(job_id: int):
    """Cancel a pending or running job queue entry."""
    ok = cancel_job(job_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Job not found or not cancellable")
    return {"ok": True}
