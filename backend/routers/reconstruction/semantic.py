"""Semantic labeling and its results."""

from __future__ import annotations

from pathlib import Path

from fastapi import Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session as DBSession

from ...db.database import get_db
from ...db.models import Reconstruction
from ...response_schemas import SemanticSummary
from ...services.errors import NotFoundError
from ...services.job_queue import LIVE_JOB_STATUSES
from ...services.reconstruction.semantic import semantic_overlay_bytes, start_semantic_labeling
from ...services.semantic_labels import is_sidecar_stale, semantic_summary
from .._errors import unexpected_error
from ._common import _raise_start_error, subrouter

router = subrouter()


class SemanticStatusOut(BaseModel):
    id: int
    semantic_status: str | None = None
    semantic_error: str | None = None
    semantic_labels_path: str | None = None

    model_config = {"from_attributes": True}


@router.post(
    "/{reconstruction_id}/semantic-labels",
    response_model=SemanticStatusOut,
    status_code=202,
)
def generate_semantic_labels(reconstruction_id: int, db: DBSession = Depends(get_db)):
    try:
        return start_semantic_labeling(reconstruction_id, db)
    except ValueError as exc:
        _raise_start_error(exc)


@router.get("/{reconstruction_id}/semantic-labels/status", response_model=SemanticStatusOut)
def get_semantic_status(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return rec


@router.get("/{reconstruction_id}/semantic-labels", responses={200: {"model": SemanticSummary}})
def get_semantic_labels_summary(
    reconstruction_id: int,
    lod: str = Query("full", pattern="^(full|medium|preview)$"),
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.semantic_status in LIVE_JOB_STATUSES:
        raise HTTPException(status_code=202, detail="Semantic labeling still in progress")
    labels_path = Path(rec.semantic_labels_path) if rec.semantic_labels_path else None
    if labels_path is None or not labels_path.exists():
        if rec.splat_path:
            fallback = Path(rec.splat_path).parent / "semantic_labels.npz"
            if fallback.exists():
                labels_path = fallback
    # Stale sidecar (older schema version) holds wrong labels — treat as absent (#498).
    if labels_path is None or not labels_path.exists() or is_sidecar_stale(labels_path):
        raise HTTPException(status_code=404, detail="Semantic labels not found")
    try:
        return semantic_summary(labels_path, lod=lod)
    except Exception as exc:
        raise unexpected_error(422, "Failed to read semantic labels") from exc


@router.get("/{reconstruction_id}/semantic-labels/overlay")
def get_semantic_overlay(
    reconstruction_id: int,
    lod: str = Query("preview", pattern="^(preview|medium)$"),
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.semantic_status in LIVE_JOB_STATUSES:
        raise HTTPException(status_code=202, detail="Semantic labeling still in progress")
    try:
        payload = semantic_overlay_bytes(rec, lod=lod)
    except NotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise unexpected_error(404, "Failed to read the semantic overlay") from exc
    return Response(content=payload, media_type="application/octet-stream")
