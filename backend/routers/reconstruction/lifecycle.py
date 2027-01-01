"""A run's status, diagnostics, lineage, reruns, log, cancellation and deletion."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator

from fastapi import Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session as DBSession
from starlette.concurrency import run_in_threadpool

from ...core.config import get_config
from ...db.database import get_db
from ...db.models import Image, Reconstruction, ReconstructionFrame
from ...services.artifact_cleanup import reconstruction_artifact_paths, remove_artifacts
from ...services.delete_guard import DeleteBlocked, commit_delete, refuse_if_compared
from ...services.job_queue import LIVE_RECONSTRUCTION_STATUSES
from ...services.reconstruction.diagnostics import (
    build_reconstruction_diagnostics,
    plan_dense_rerun,
)
from ...services.reconstruction.pipeline import cancel_reconstruction, start_reconstruction
from ...services.reconstruction.restart import plan_restart
from ...services.reconstruction.state import current_reconstruction_status_version, get_rec_log
from ._common import _raise_start_error, get_reconstruction_or_404, subrouter
from .schemas import ReconstructionContract, ReconstructionOut

router = subrouter()


class DenseRerunIn(BaseModel):
    """Explicit acknowledgement before a weak-area rerun is queued."""

    confirm: bool = False


class RestartIn(BaseModel):
    """Explicit acknowledgement before a run is started again."""

    confirm: bool = False


class RestartPlanOut(BaseModel):
    allowed: bool
    reason: str | None
    preset: str
    photo_count: int


class ReconstructionImageDiagnostic(BaseModel):
    id: int
    filename: str
    timestamp: str | None = None
    latitude: float | None = None
    longitude: float | None = None
    altitude_m: float | None = None
    colmap_error_px: float | None = None
    registered: bool


class ReconstructionTimelineBucket(BaseModel):
    bucket: int
    start_index: int
    end_index: int
    total: int
    unregistered: int
    unregistered_pct: float


class ReconstructionMapHeatPoint(BaseModel):
    id: int
    filename: str
    latitude: float
    longitude: float
    weight: int


class ReconstructionSuggestion(BaseModel):
    code: str
    title: str
    detail: str
    setting: dict | None = None


class ReconstructionDiagnosticsSummary(BaseModel):
    frames_used: int
    registered_count: int | None
    unregistered_count: int | None
    registration_pct: float | None
    matcher: str


class PlacedPhotosGap(BaseModel):
    count: int
    first: str
    last: str


class PlacedPhotosSession(BaseModel):
    session_id: int
    name: str | None
    total: int
    placed: int
    longest_gap: PlacedPhotosGap | None


class ReconstructionDiagnosticsOut(BaseModel):
    reconstruction_id: int
    summary: ReconstructionDiagnosticsSummary
    model_found: bool
    sessions: list[PlacedPhotosSession]
    registered_images: list[ReconstructionImageDiagnostic]
    unregistered_images: list[ReconstructionImageDiagnostic]
    timeline_heatmap: list[ReconstructionTimelineBucket]
    map_heatmap: list[ReconstructionMapHeatPoint]
    suggestions: list[ReconstructionSuggestion]


@router.get(
    "/{reconstruction_id}/status", response_model=ReconstructionOut,
    responses={200: {"model": ReconstructionContract}}
)
def get_status(rec: Reconstruction = Depends(get_reconstruction_or_404)):
    return rec


@router.get("/{reconstruction_id}/diagnostics", response_model=ReconstructionDiagnosticsOut)
def get_diagnostics(
    rec: Reconstruction = Depends(get_reconstruction_or_404), db: DBSession = Depends(get_db)
):
    return build_reconstruction_diagnostics(db, rec)


def _dense_rerun_plan_or_http_error(rec: Reconstruction, db: DBSession) -> dict:
    try:
        return plan_dense_rerun(db, rec)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{reconstruction_id}/dense-rerun-plan")
def get_dense_rerun_plan(
    rec: Reconstruction = Depends(get_reconstruction_or_404), db: DBSession = Depends(get_db)
):
    """Preview the explicit child rerun; this endpoint never starts work."""
    return _dense_rerun_plan_or_http_error(rec, db)


@router.post("/{reconstruction_id}/dense-rerun", response_model=ReconstructionOut, status_code=201)
def start_dense_rerun(
    reconstruction_id: int, body: DenseRerunIn, db: DBSession = Depends(get_db)
):
    """Queue a denser child reconstruction only after an explicit confirmation."""
    if not body.confirm:
        raise HTTPException(status_code=422, detail="Set confirm=true to queue the dense rerun")
    rec = get_reconstruction_or_404(reconstruction_id, db)
    active_child = db.query(Reconstruction).filter(
        Reconstruction.parent_reconstruction_id == rec.id,
        Reconstruction.status.in_(LIVE_RECONSTRUCTION_STATUSES),
    ).first()
    if active_child:
        raise HTTPException(
            status_code=409,
            detail=f"Dense rerun {active_child.id} is already in progress",
        )
    plan = _dense_rerun_plan_or_http_error(rec, db)
    try:
        return start_reconstruction(
            rec.session_id,
            plan["preset"],
            db,
            parent_reconstruction_id=rec.id,
            selected_image_ids=plan["rerun_image_ids"],
        )
    except ValueError as exc:
        _raise_start_error(exc)


@router.get("/{reconstruction_id}/photos", response_model=list[int])
def get_photos(
    rec: Reconstruction = Depends(get_reconstruction_or_404), db: DBSession = Depends(get_db)
):
    """The IDs of the photos a run was started with, in the order they were taken."""
    rows = (
        db.query(Image.id)
        .join(ReconstructionFrame, ReconstructionFrame.image_id == Image.id)
        .filter(ReconstructionFrame.reconstruction_id == rec.id)
        .order_by(Image.timestamp.is_(None), Image.timestamp, Image.id)
    )
    return [image_id for (image_id,) in rows]


@router.get("/{reconstruction_id}/restart-plan", response_model=RestartPlanOut)
def get_restart_plan(
    rec: Reconstruction = Depends(get_reconstruction_or_404), db: DBSession = Depends(get_db)
):
    """Say whether a failed or cancelled run can start again; this never starts work."""
    return plan_restart(db, rec)


@router.post("/{reconstruction_id}/restart", response_model=ReconstructionOut, status_code=201)
def restart(reconstruction_id: int, body: RestartIn, db: DBSession = Depends(get_db)):
    """Queue a new run with the failed one's preset and photos, leaving that one as it is."""
    if not body.confirm:
        raise HTTPException(status_code=422, detail="Set confirm=true to start the run again")
    rec = get_reconstruction_or_404(reconstruction_id, db)
    plan = plan_restart(db, rec)
    if not plan["allowed"]:
        raise HTTPException(status_code=409 if plan["conflict"] else 422, detail=plan["reason"])
    try:
        return start_reconstruction(
            rec.session_id,
            rec.preset,
            db,
            source_session_ids=(
                json.loads(rec.source_session_ids) if rec.source_session_ids else None
            ),
            parent_reconstruction_id=rec.parent_reconstruction_id,
            selected_image_ids=plan["image_ids"],
        )
    except ValueError as exc:
        _raise_start_error(exc)


def _ancestor_chain(rec: Reconstruction) -> list[int]:
    chain: list[int] = []
    seen = {rec.id}
    current = rec.parent
    while current is not None and current.id not in seen:
        chain.append(current.id)
        seen.add(current.id)
        current = current.parent
    return chain


@router.get("/{reconstruction_id}/lineage")
def get_lineage(rec: Reconstruction = Depends(get_reconstruction_or_404)):
    return {
        "id": rec.id,
        "parent_reconstruction_id": rec.parent_reconstruction_id,
        "ancestor_ids": _ancestor_chain(rec),
        "child_ids": [c.id for c in rec.children],
    }


def _status_sse_payload(rec: Reconstruction) -> str:
    body = ReconstructionOut.model_validate(rec).model_dump(mode="json")
    return f"event: status\ndata: {json.dumps(body, separators=(',', ':'))}\n\n"


# Waiting on a threading.Condition here would pin an anyio worker thread for the
# life of every open SSE connection.  Polling the (cheap, in-memory) version
# counter costs a sleeping task instead; the interval only bounds how late a
# status change reaches the browser.
_STATUS_CHANGE_POLL_S = 0.25


async def _await_status_change(
    rec_id: int,
    last_version: int,
    timeout_s: float = 15.0,
) -> int:
    deadline = time.monotonic() + timeout_s
    while True:
        version = current_reconstruction_status_version(rec_id)
        if version > last_version:
            return version
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return last_version
        await asyncio.sleep(min(_STATUS_CHANGE_POLL_S, remaining))


@router.get("/{reconstruction_id}/status/events")
async def stream_status_events(
    rec: Reconstruction = Depends(get_reconstruction_or_404), db: DBSession = Depends(get_db)
):
    # Release the FastAPI request-scoped session immediately — we create
    # short-lived sessions per poll iteration inside the generator so that
    # long-running SSE connections don't hold pooled connections open for
    # the duration of the reconstruction run.
    reconstruction_id = rec.id
    db.close()

    from backend.db.database import SessionLocal as _SessionLocal

    def read_status() -> str | None:
        sdb = _SessionLocal()
        try:
            rec = sdb.query(Reconstruction).filter(
                Reconstruction.id == reconstruction_id
            ).first()
            return None if rec is None else _status_sse_payload(rec)
        finally:
            sdb.close()

    async def events() -> AsyncIterator[str]:
        version = current_reconstruction_status_version(reconstruction_id)
        deadline = time.monotonic() + 3600.0  # 1h hard cap
        while time.monotonic() < deadline:
            # Only the short query holds a worker thread, never the whole stream.
            payload = await run_in_threadpool(read_status)
            if payload is None:
                yield "event: deleted\ndata: {}\n\n"
                return
            yield payload
            new_version = await _await_status_change(reconstruction_id, version)
            if new_version == version:
                yield ": keepalive\n\n"
            else:
                version = new_version

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.post(
    "/{reconstruction_id}/cancel", response_model=ReconstructionOut,
    responses={200: {"model": ReconstructionContract}}
)
def request_cancel(
    rec: Reconstruction = Depends(get_reconstruction_or_404), db: DBSession = Depends(get_db)
):
    if rec.status not in LIVE_RECONSTRUCTION_STATUSES:
        raise HTTPException(status_code=409, detail="Reconstruction is not running")

    # Conditional: a run that finished since the read above must stay finished.
    cancelling = db.query(Reconstruction).filter(
        Reconstruction.id == rec.id,
        Reconstruction.status.in_(LIVE_RECONSTRUCTION_STATUSES),
    ).update(
        {"status": "cancelling", "step": "cancelling", "error_msg": None},
        synchronize_session=False,
    )
    db.commit()
    if not cancelling:
        raise HTTPException(status_code=409, detail="Reconstruction is not running")
    cancel_reconstruction(rec.id)
    db.refresh(rec)
    return rec


@router.delete("/{reconstruction_id}")
def delete_reconstruction(
    rec: Reconstruction = Depends(get_reconstruction_or_404), db: DBSession = Depends(get_db)
):
    if rec.status in LIVE_RECONSTRUCTION_STATUSES:
        raise HTTPException(
            status_code=409,
            detail=(
                "Cancel running reconstruction and wait for it to stop "
                "before deleting artifacts"
            ),
        )
    try:
        refuse_if_compared(db, f"Reconstruction {rec.id}", reconstruction_ids=[rec.id])
    except DeleteBlocked as blocked:
        return blocked.response()
    cfg = get_config()
    paths = reconstruction_artifact_paths(rec, cfg)
    # Dense re-run children keep their own artifacts; ON DELETE SET NULL detaches them.
    db.delete(rec)
    # Rows first, files second (#945): a refused commit leaves every file in place.
    commit_delete(db, f"Reconstruction {rec.id}")
    remove_artifacts(paths, cfg)
    return {"ok": True}


@router.get("/{reconstruction_id}/log")
def get_log(
    reconstruction_id: int,
    limit: int = Query(100, ge=1, le=500),
    db: DBSession = Depends(get_db),
):
    get_reconstruction_or_404(reconstruction_id, db)
    lines = get_rec_log(reconstruction_id)
    return {"lines": lines[-limit:]}
