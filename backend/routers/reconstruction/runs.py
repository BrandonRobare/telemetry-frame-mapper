"""Backends, preflight and starting a run."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Literal

import psutil
from fastapi import Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session as DBSession

from ...core.config import get_webodm_config
from ...db.database import get_db
from ...db.models import Image, TargetArea
from ...db.models import Session as SessionModel
from ...response_schemas import PreflightLighting
from ...services.preflight_quality import build_preflight_quality_report
from ...services.reconstruction.colmap import photos_of_another_size
from ...services.reconstruction.pipeline import (
    images_for_run,
    pictures_memory_bytes,
    start_reconstruction,
)
from ...services.webodm import WebODMError, create_project, create_task, validate_connection_config
from ._common import _raise_start_error, subrouter
from .schemas import ReconstructionOut

router = subrouter()

VALID_PRESETS = {"quick", "full"}
VALID_BACKENDS = {"colmap", "webodm"}


class StartIn(BaseModel):
    session_id: int | None = None
    session_ids: list[int] | None = None
    preset: str = "quick"
    target_area_id: int | None = None
    parent_reconstruction_id: int | None = None
    backend: str = "colmap"
    webodm_options: list[WebODMTaskOption] = Field(default_factory=list)

    @field_validator("preset")
    @classmethod
    def validate_preset(cls, v: str) -> str:
        if v not in VALID_PRESETS:
            raise ValueError(f"preset must be one of {VALID_PRESETS}")
        return v

    @field_validator("backend")
    @classmethod
    def validate_backend(cls, v: str) -> str:
        if v not in VALID_BACKENDS:
            raise ValueError(f"backend must be one of {VALID_BACKENDS}")
        return v

    @field_validator("session_ids")
    @classmethod
    def validate_session_ids(cls, v: list[int] | None) -> list[int] | None:
        if v is not None and len(v) < 2:
            raise ValueError("session_ids must contain at least two session IDs")
        return v


class WebODMReconstructionOut(BaseModel):
    """A submitted remote task; poll it through the existing WebODM API."""

    backend: str = "webodm"
    session_id: int
    project_id: int
    task_id: int
    images_submitted: int
    status_url: str
    results_url: str


class WebODMTaskOption(BaseModel):
    name: str = Field(min_length=1)
    value: str | int | float | bool


class HistogramBin(BaseModel):
    min: float
    max: float
    count: int


class PreflightCompletenessOut(BaseModel):
    missing: int
    completeness_pct: float


class PreflightTimestampOut(PreflightCompletenessOut):
    duplicate_groups: int
    duplicate_frames: int
    gap_count: int
    max_gap_s: float
    typical_gap_s: float | None
    gap_threshold_s: float | None


class PreflightImageQualityOut(BaseModel):
    blur_threshold: float
    dark_threshold: float
    bright_threshold: float
    blur_count: int
    dark_count: int
    bright_count: int
    blur_pct: float
    dark_pct: float
    bright_pct: float
    flag_counts: dict[str, int]
    sharpness_histogram: list[HistogramBin]
    brightness_histogram: list[HistogramBin]
    lighting: dict


class PreflightCoverageOut(BaseModel):
    footprint_count: int
    footprint_coverage_pct: float
    estimated_overlap_pct: float | None
    union_area: float
    summed_footprint_area: float
    warnings: list[str]


class PreflightReportOut(BaseModel):
    session_id: int
    total_frames: int
    usable_frames: int
    gps: PreflightCompletenessOut
    timestamps: PreflightTimestampOut
    quality: PreflightImageQualityOut
    coverage: PreflightCoverageOut
    warnings: list[str]
    safe_to_reconstruct: str
    recommended_action: str


class PreflightImageQualityContract(PreflightImageQualityOut):
    lighting: PreflightLighting


class PreflightReportContract(PreflightReportOut):
    quality: PreflightImageQualityContract


def _webodm_start_error(exc: WebODMError) -> HTTPException:
    return HTTPException(status_code=422, detail=str(exc))


def _webodm_backend_status() -> dict:
    config = get_webodm_config()
    try:
        validate_connection_config(config)
    except WebODMError:
        logging.getLogger("backend").warning(
            "WebODM backend is unavailable", exc_info=True
        )
        return {
            "id": "webodm",
            "available": False,
            "detail": "WebODM connection is unavailable; review configuration and server logs.",
        }
    return {
        "id": "webodm",
        "available": True,
        "detail": "Submits a remote WebODM task; poll and pull results through /webodm.",
    }


@router.get("/backends")
def list_backends():
    """List selectable reconstruction backends without exposing credentials."""
    return {
        "backends": [
            {
                "id": "colmap",
                "available": True,
                "detail": "Runs the local COLMAP reconstruction through the persistent job queue.",
            },
            _webodm_backend_status(),
        ]
    }


def _start_webodm_reconstruction(body: StartIn, db: DBSession) -> WebODMReconstructionOut:
    config = get_webodm_config()
    try:
        validate_connection_config(config)
    except WebODMError as exc:
        raise _webodm_start_error(exc) from exc
    if body.session_id is None or body.session_ids is not None:
        raise HTTPException(
            status_code=422,
            detail=(
                "WebODM backend requires exactly one session_id; multi-session runs are unsupported"
            ),
        )
    if body.target_area_id is not None or body.parent_reconstruction_id is not None:
        raise HTTPException(
            status_code=422,
            detail="WebODM backend does not support target-area crops or reconstruction lineage",
        )
    session = db.query(SessionModel).filter(SessionModel.id == body.session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    image_rows = db.query(Image).filter(
        Image.session_id == session.id, Image.usable.is_(True)
    ).all()
    images = [Path(image.filepath) for image in image_rows if Path(image.filepath).is_file()]
    if len(images) < 2:
        raise HTTPException(status_code=422, detail="Session needs at least two usable image files")
    try:
        project_id = create_project(config, session.name)
        task_id = create_task(
            config,
            project_id,
            session.name,
            images,
            [option.model_dump() for option in body.webodm_options],
        )
    except WebODMError as exc:
        raise _webodm_start_error(exc) from exc
    root = f"/webodm/projects/{project_id}/tasks/{task_id}"
    return WebODMReconstructionOut(
        session_id=session.id,
        project_id=project_id,
        task_id=task_id,
        images_submitted=len(images),
        status_url=root,
        results_url=f"{root}/results",
    )


@router.get(
    "/preflight/{session_id}", response_model=PreflightReportOut,
    responses={200: {"model": PreflightReportContract}}
)
def get_preflight_report(session_id: int, db: DBSession = Depends(get_db)):
    try:
        return build_preflight_quality_report(session_id, db)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


def _target_area_geojson(target_area_id: int | None, db: DBSession) -> str | None:
    if target_area_id is None:
        return None
    ta = db.query(TargetArea).filter(TargetArea.id == target_area_id).first()
    if not ta:
        raise HTTPException(status_code=404, detail="Target area not found")
    if not ta.geom_geojson:
        raise HTTPException(status_code=422, detail="Target area has no geometry defined")
    return ta.geom_geojson


# The rest is for the system, the app and the splats.
_MEMORY_FOR_PICTURES = 0.75


class MemoryShortOut(BaseModel):
    needed_gb: float
    total_gb: float


class PhotoSizesOut(BaseModel):
    total: int
    image_ids: list[int]
    left_out: int
    kept_filename: str | None
    kept_width: int | None
    kept_height: int | None
    memory_short: MemoryShortOut | None  # set only if there is too little


@router.get("/photo-sizes", response_model=PhotoSizesOut)
def get_photo_sizes(
    session_ids: list[int] = Query(min_length=1),
    target_area_id: int | None = None,
    preset: Literal["quick", "full"] = "quick",
    db: DBSession = Depends(get_db),
):
    """The photos of a run started now, and what their sizes mean: some left out, and memory."""
    images = images_for_run(db, session_ids, _target_area_geojson(target_area_id, db))
    left_out, kept = photos_of_another_size(images)
    needed, total = pictures_memory_bytes(images, preset), psutil.virtual_memory().total
    short = needed is not None and needed > total * _MEMORY_FOR_PICTURES
    return PhotoSizesOut(
        total=len(images),
        image_ids=[img.id for img in images],
        left_out=left_out,
        kept_filename=kept and kept.filename,
        kept_width=kept and kept.width,
        kept_height=kept and kept.height,
        memory_short=(
            MemoryShortOut(
                needed_gb=round(needed / 1024**3, 1), total_gb=round(total / 1024**3, 1)
            )
            if short else None
        ),
    )


@router.post("/start", response_model=ReconstructionOut | WebODMReconstructionOut, status_code=201)
def start(body: StartIn, db: DBSession = Depends(get_db)):
    if body.backend == "webodm":
        return _start_webodm_reconstruction(body, db)
    if body.session_ids is not None:
        # Multi-session merge
        from ...services.session_merge import (
            SessionMergeError,
            validate_sessions_for_merge,
        )

        try:
            validate_sessions_for_merge(body.session_ids, db)
        except SessionMergeError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        target_area_geojson = _target_area_geojson(body.target_area_id, db)

        try:
            rec = start_reconstruction(
                body.session_id or body.session_ids[0],
                body.preset,
                db,
                target_area_geojson=target_area_geojson,
                source_session_ids=body.session_ids,
                parent_reconstruction_id=body.parent_reconstruction_id,
            )
        except ValueError as exc:
            _raise_start_error(exc)
        return rec

    # Single-session path (backward compatible)
    if body.session_id is None:
        raise HTTPException(
            status_code=422,
            detail="Either session_id or session_ids must be provided",
        )

    target_area_geojson = _target_area_geojson(body.target_area_id, db)
    try:
        rec = start_reconstruction(
            body.session_id, body.preset, db,
            target_area_geojson=target_area_geojson,
            parent_reconstruction_id=body.parent_reconstruction_id,
        )
    except ValueError as exc:
        _raise_start_error(exc)
    return rec
