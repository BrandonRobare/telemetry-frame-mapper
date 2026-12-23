from __future__ import annotations

import asyncio
import json
import logging
import math
import tempfile
import time
import zipfile
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Annotated

import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session as DBSession
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from ..core.config import get_config, get_render_config, get_webodm_config
from ..core.paths import confine_path
from ..db.database import get_db
from ..db.models import (
    Image,
    Reconstruction,
    ReconstructionFrame,
    SessionFrameSelection,
    TargetArea,
)
from ..db.models import Session as SessionModel
from ..response_schemas import (
    CheckpointValidationReport,
    CoverageGapCell,
    EffectiveSplatSettings,
    GeoTransform,
    OrthoStatus,
    PreflightLighting,
    QualityScorecard,
    SemanticSummary,
    TrainingMetricPoint,
)
from ..services.artifact_cleanup import reconstruction_artifact_paths, remove_artifacts
from ..services.camera_calibration import build_calibration_drift_report
from ..services.colmap_io import _pick_best_submodel, read_model
from ..services.delete_guard import DeleteBlocked, commit_delete, refuse_if_compared
from ..services.errors import AlreadyRunningError, NotFoundError
from ..services.job_queue import (
    LIVE_JOB_STATUSES,
    LIVE_RECONSTRUCTION_STATUSES,
    FinishedReconstructionStatus,
    LiveReconstructionStatus,
)
from ..services.preflight_quality import build_preflight_quality_report
from ..services.quality_report import (
    build_quality_scorecard,
    parse_surveyed_points_3d,
    validate_held_out_checkpoints,
)
from ..services.reconstruction.diagnostics import build_reconstruction_diagnostics, plan_dense_rerun
from ..services.reconstruction.flythrough import start_flythrough_render
from ..services.reconstruction.georef import (
    NotGeoreferencedError,
    _load_geo_transform_for_reconstruction,
    _require_geo_transform,
)
from ..services.reconstruction.mesh import _write_mesh_georef, start_mesh_export
from ..services.reconstruction.pipeline import cancel_reconstruction, start_reconstruction
from ..services.reconstruction.pointcloud import _export_point_cloud
from ..services.reconstruction.semantic import semantic_overlay_bytes, start_semantic_labeling
from ..services.reconstruction.splat_artifacts import compute_coverage_gaps
from ..services.reconstruction.state import current_reconstruction_status_version, get_rec_log
from ..services.semantic_labels import is_sidecar_stale, semantic_summary
from ..services.splat_cleanup import cleanup_ply_file
from ..services.splat_transform import cleanup_splat as _splat_transform_cleanup
from ..services.splat_transform import (
    compress_splat as _splat_transform_compress,
)
from ..services.splat_transform import (
    splat_transform_available as _splat_transform_probe,
)
from ..services.surface_heights import (
    MAX_QUERY_POINTS,
    SplatSurface,
    SurfaceUnavailableError,
    load_surface,
)
from ..services.webodm import WebODMError, create_project, create_task, validate_connection_config
from ._errors import unexpected_error

router = APIRouter(prefix="/reconstruction", tags=["reconstruction"])
logger = logging.getLogger(__name__)
VALID_PRESETS = {"quick", "full"}
VALID_BACKENDS = {"colmap", "webodm"}


def _safe_export_http_path(path: Path) -> Path:
    cfg = get_config()
    try:
        return confine_path(path, Path(cfg.exports_dir))
    except ValueError as exc:
        raise HTTPException(status_code=403, detail="Invalid export path") from exc


def _reconstruction_artifact_path(reconstruction_id: int, filename: str) -> Path:
    cfg = get_config()
    return _safe_export_http_path(Path(cfg.exports_dir) / str(reconstruction_id) / filename)


def _safe_owned_http_path(path: Path, *, allow_processed: bool = False) -> Path:
    cfg = get_config()
    roots = [Path(cfg.exports_dir)]
    if allow_processed:
        roots.append(Path(cfg.processed_dir))
    for root in roots:
        try:
            return confine_path(path, root)
        except ValueError:
            continue
    raise HTTPException(status_code=403, detail="Invalid artifact path")


def _bundle_metadata(rec: Reconstruction, files: dict[str, str | None]) -> dict:
    return {
        "id": rec.id,
        "session_id": rec.session_id,
        "source_session_ids": (
            json.loads(rec.source_session_ids) if rec.source_session_ids else None
        ),
        "status": rec.status,
        "mesh_status": rec.mesh_status,
        "frames_used": rec.frames_used,
        "frames_registered": rec.frames_registered,
        "psnr": rec.psnr,
        "ssim": rec.ssim,
        "files": files,
    }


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


class DenseRerunIn(BaseModel):
    """Explicit acknowledgement before a weak-area rerun is queued."""

    confirm: bool = False


class ReconstructionOut(BaseModel):
    id: int
    session_id: int
    parent_reconstruction_id: int | None = None
    source_session_ids: list[int] | None = None
    status: str
    preset: str
    progress_pct: float
    step: str
    frames_used: int
    frames_registered: int | None
    gaussian_count: int | None
    psnr: float | None
    ssim: float | None
    training_metrics: list[dict] | None = None
    effective_splat_settings: dict[str, object] | None = None
    error_msg: str | None
    geo_transform: str | None
    splat_path: str | None
    pointcloud_path: str | None = None
    mesh_glb_path: str | None = None
    mesh_obj_path: str | None = None
    mesh_mtl_path: str | None = None
    mesh_status: str | None = None
    mesh_error: str | None = None
    flythrough_path: str | None = None
    flythrough_status: str | None = None
    flythrough_error: str | None = None
    semantic_status: str | None = None
    semantic_error: str | None = None
    semantic_labels_path: str | None = None

    model_config = {"from_attributes": True}

    @field_validator("training_metrics", mode="before")
    @classmethod
    def parse_training_metrics(cls, v: object) -> list[dict] | None:
        if isinstance(v, str):
            return json.loads(v)
        return v  # type: ignore[return-value]

    @field_validator("effective_splat_settings", mode="before")
    @classmethod
    def parse_effective_splat_settings(cls, v: object) -> dict[str, object] | None:
        if isinstance(v, str):
            return json.loads(v)
        return v  # type: ignore[return-value]

    @field_validator("source_session_ids", mode="before")
    @classmethod
    def parse_source_session_ids(cls, v: object) -> list[int] | None:
        if v is None:
            return None
        if isinstance(v, str):
            return json.loads(v)
        if isinstance(v, list):
            return v  # type: ignore[return-value]
        return None


class ReconstructionContract(ReconstructionOut):
    """Precise wire documentation; ReconstructionOut still controls serialization."""

    status: LiveReconstructionStatus | FinishedReconstructionStatus
    training_metrics: list[TrainingMetricPoint] | None
    effective_splat_settings: EffectiveSplatSettings | None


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
    score: int
    recommended_action: str
    match_density: dict | None = None


class PreflightImageQualityContract(PreflightImageQualityOut):
    lighting: PreflightLighting


class PreflightReportContract(PreflightReportOut):
    quality: PreflightImageQualityContract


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


class ReconstructionDiagnosticsOut(BaseModel):
    reconstruction_id: int
    summary: dict
    registered_images: list[ReconstructionImageDiagnostic]
    unregistered_images: list[ReconstructionImageDiagnostic]
    timeline_heatmap: list[ReconstructionTimelineBucket]
    map_heatmap: list[ReconstructionMapHeatPoint]
    suggestions: list[ReconstructionSuggestion]



class MeshStatusOut(BaseModel):
    id: int
    mesh_status: str | None = None
    mesh_error: str | None = None
    mesh_glb_path: str | None = None
    mesh_obj_path: str | None = None
    mesh_mtl_path: str | None = None

    model_config = {"from_attributes": True}


class FlythroughStatusOut(BaseModel):
    id: int
    flythrough_status: str | None = None
    flythrough_error: str | None = None
    flythrough_path: str | None = None

    model_config = {"from_attributes": True}



class SemanticStatusOut(BaseModel):
    id: int
    semantic_status: str | None = None
    semantic_error: str | None = None
    semantic_labels_path: str | None = None

    model_config = {"from_attributes": True}

class FlythroughKeyframe(BaseModel):
    position: list[float]
    target: list[float] = Field(default_factory=lambda: [0.0, 0.0, 0.0])
    duration_s: float = 3.0

    @field_validator("position", "target")
    @classmethod
    def validate_vec3(cls, v: list[float]) -> list[float]:
        if len(v) != 3:
            raise ValueError("must contain exactly three numbers")
        return [float(value) for value in v]

    @field_validator("duration_s")
    @classmethod
    def validate_duration(cls, v: float) -> float:
        if v <= 0:
            raise ValueError("duration_s must be positive")
        return v


class RenderVideoIn(BaseModel):
    keyframes: list[FlythroughKeyframe]
    fps: int = Field(
        default_factory=lambda: int(get_render_config().get("flythrough_fps", 30)),
        ge=1,
        le=60,
    )
    width: int = Field(
        default_factory=lambda: int(get_render_config().get("flythrough_width", 1920)),
        ge=320,
        le=7680,
    )
    height: int = Field(
        default_factory=lambda: int(get_render_config().get("flythrough_height", 1080)),
        ge=240,
        le=4320,
    )

    @field_validator("keyframes")
    @classmethod
    def validate_keyframes(cls, v: list[FlythroughKeyframe]) -> list[FlythroughKeyframe]:
        if len(v) < 2:
            raise ValueError("At least two keyframes are required")
        return v


# ---- Quality report request / response models ----


class SurveyedPointIn(BaseModel):
    """A surveyed checkpoint: UTM easting/northing (m) in the reconstruction's zone.

    ``z`` is height in the reconstruction's geo-transform vertical frame. The zone is
    the ``utm_zone`` of ``GET /reconstruction/{id}/geo-transform``.
    """
    label: str | None = None
    x: float
    y: float
    z: float


class CheckpointValidationIn(BaseModel):
    points: list[SurveyedPointIn]

    @field_validator("points")
    @classmethod
    def at_least_one(cls, v: list[SurveyedPointIn]) -> list[SurveyedPointIn]:
        if len(v) == 0:
            raise ValueError("At least one checkpoint is required")
        return v


def _raise_start_error(exc: ValueError) -> None:
    status = {NotFoundError: 404, AlreadyRunningError: 409}.get(type(exc), 422)
    raise HTTPException(status_code=status, detail=str(exc)) from exc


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


@router.post("/start", response_model=ReconstructionOut | WebODMReconstructionOut, status_code=201)
def start(body: StartIn, db: DBSession = Depends(get_db)):
    if body.backend == "webodm":
        return _start_webodm_reconstruction(body, db)
    if body.session_ids is not None:
        # Multi-session merge
        from ..services.session_merge import (
            SessionMergeError,
            validate_sessions_for_merge,
        )

        try:
            validate_sessions_for_merge(body.session_ids, db)
        except SessionMergeError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        target_area_geojson: str | None = None
        if body.target_area_id is not None:
            ta = db.query(TargetArea).filter(TargetArea.id == body.target_area_id).first()
            if not ta:
                raise HTTPException(status_code=404, detail="Target area not found")
            if not ta.geom_geojson:
                raise HTTPException(
                    status_code=422, detail="Target area has no geometry defined"
                )
            target_area_geojson = ta.geom_geojson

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

    target_area_geojson: str | None = None
    if body.target_area_id is not None:
        ta = db.query(TargetArea).filter(TargetArea.id == body.target_area_id).first()
        if not ta:
            raise HTTPException(status_code=404, detail="Target area not found")
        if not ta.geom_geojson:
            raise HTTPException(status_code=422, detail="Target area has no geometry defined")
        target_area_geojson = ta.geom_geojson
    try:
        rec = start_reconstruction(
            body.session_id, body.preset, db,
            target_area_geojson=target_area_geojson,
            parent_reconstruction_id=body.parent_reconstruction_id,
        )
    except ValueError as exc:
        _raise_start_error(exc)
    return rec


@router.get(
    "/{reconstruction_id}/status", response_model=ReconstructionOut,
    responses={200: {"model": ReconstructionContract}}
)
def get_status(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return rec


@router.get("/{reconstruction_id}/diagnostics", response_model=ReconstructionDiagnosticsOut)
def get_diagnostics(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return build_reconstruction_diagnostics(db, rec)


def _dense_rerun_plan_or_http_error(rec: Reconstruction, db: DBSession) -> dict:
    try:
        return plan_dense_rerun(db, rec)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{reconstruction_id}/dense-rerun-plan")
def get_dense_rerun_plan(reconstruction_id: int, db: DBSession = Depends(get_db)):
    """Preview the explicit child rerun; this endpoint never starts work."""
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return _dense_rerun_plan_or_http_error(rec, db)


@router.post("/{reconstruction_id}/dense-rerun", response_model=ReconstructionOut, status_code=201)
def start_dense_rerun(
    reconstruction_id: int, body: DenseRerunIn, db: DBSession = Depends(get_db)
):
    """Queue a denser child reconstruction only after an explicit confirmation."""
    if not body.confirm:
        raise HTTPException(status_code=422, detail="Set confirm=true to queue the dense rerun")
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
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
def get_lineage(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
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
async def stream_status_events(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = await run_in_threadpool(
        lambda: db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    )
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    # Release the FastAPI request-scoped session immediately — we create
    # short-lived sessions per poll iteration inside the generator so that
    # long-running SSE connections don't hold pooled connections open for
    # the duration of the reconstruction run.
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
def request_cancel(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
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
    cancel_reconstruction(reconstruction_id)
    db.refresh(rec)
    return rec


@router.delete("/{reconstruction_id}")
def delete_reconstruction(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status in LIVE_RECONSTRUCTION_STATUSES:
        raise HTTPException(
            status_code=409,
            detail=(
                "Cancel running reconstruction and wait for it to stop "
                "before deleting artifacts"
            ),
        )
    try:
        refuse_if_compared(db, f"Reconstruction {reconstruction_id}", reconstruction_ids=[rec.id])
    except DeleteBlocked as blocked:
        return blocked.response()
    cfg = get_config()
    paths = reconstruction_artifact_paths(rec, cfg)
    # Dense re-run children keep their own artifacts; ON DELETE SET NULL detaches them.
    db.delete(rec)
    # Rows first, files second (#945): a refused commit leaves every file in place.
    commit_delete(db, f"Reconstruction {reconstruction_id}")
    remove_artifacts(paths, cfg)
    return {"ok": True}


class FrameSelectionIn(BaseModel):
    session_id: int
    image_ids: list[int]


@router.post("/frame-selection", status_code=204)
def set_frame_selection(body: FrameSelectionIn, db: DBSession = Depends(get_db)):
    try:
        db.query(SessionFrameSelection).filter(
            SessionFrameSelection.session_id == body.session_id
        ).delete()
        for image_id in body.image_ids:
            db.add(SessionFrameSelection(session_id=body.session_id, image_id=image_id))
        db.commit()
    except Exception as exc:
        db.rollback()
        raise unexpected_error(422, "Could not save the frame selection") from exc


@router.delete("/frame-selection/{session_id}", status_code=204)
def clear_frame_selection(session_id: int, db: DBSession = Depends(get_db)):
    try:
        db.query(SessionFrameSelection).filter(
            SessionFrameSelection.session_id == session_id
        ).delete()
        db.commit()
    except Exception as exc:
        db.rollback()
        raise unexpected_error(422, "Could not clear the frame selection") from exc


@router.get("/frame-selection/{session_id}")
def get_frame_selection(session_id: int, db: DBSession = Depends(get_db)):
    rows = db.query(SessionFrameSelection).filter(
        SessionFrameSelection.session_id == session_id
    ).all()
    return {"image_ids": [r.image_id for r in rows]}


@router.get("/{reconstruction_id}/splat")
def download_splat(
    reconstruction_id: int,
    lod: str = Query("full", pattern="^(full|medium|preview)$"),
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=202, detail="Reconstruction still in progress")

    path_map = {
        "full": rec.splat_path,
        "medium": rec.splat_medium_path,
        "preview": rec.splat_preview_path,
    }
    if not path_map[lod]:
        raise HTTPException(status_code=404, detail=f"Splat file ({lod}) not found on disk")
    splat_path = _safe_owned_http_path(Path(path_map[lod]))
    if not splat_path.exists():
        raise HTTPException(status_code=404, detail=f"Splat file ({lod}) not found on disk")

    return FileResponse(
        splat_path,
        media_type="application/octet-stream",
        filename=f"splat_{reconstruction_id}_{lod}.ply",
    )


@router.get("/{reconstruction_id}/pointcloud")
def download_pointcloud(
    reconstruction_id: int,
    format: str = Query("las", pattern="^(las|laz)$"),
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=202, detail="Reconstruction still in progress")

    ext = "laz" if format == "laz" else "las"
    canonical = _reconstruction_artifact_path(rec.id, f"pointcloud.{ext}")

    if not canonical.exists():
        if not rec.colmap_dir:
            raise HTTPException(status_code=404, detail="COLMAP workspace not found")
        if not rec.splat_path or not Path(rec.splat_path).exists():
            raise HTTPException(status_code=404, detail="Splat file not found on disk")
        try:
            _export_point_cloud(
                Path(rec.colmap_dir),
                Path(rec.splat_path),
                canonical,
                laz_backend=(format == "laz"),
            )
        except Exception as exc:
            raise unexpected_error(422, "Failed to export point cloud") from exc
        # Cache the pointcloud path: track both so the reconstruct-out model
        # can surface which formats are available.
        if ext == "las":
            rec.pointcloud_path = str(canonical)
        db.commit()

    media_type = "application/vnd.las" if ext == "las" else "application/octet-stream"
    filename = f"pointcloud_{reconstruction_id}.{ext}"
    return FileResponse(
        canonical,
        media_type=media_type,
        filename=filename,
    )


@router.post("/{reconstruction_id}/potree")
def generate_potree_export(reconstruction_id: int, db: DBSession = Depends(get_db)):
    """Convert an already-generated LAS/LAZ point cloud for Potree hosting."""
    from ..services.potree_export import export_potree

    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if not rec.pointcloud_path:
        raise HTTPException(
            status_code=422,
            detail="LAS point cloud is unavailable; download the reconstruction point cloud first",
        )
    try:
        source_path = _safe_export_http_path(Path(rec.pointcloud_path))
        metadata_path = export_potree(
            source_path, _reconstruction_artifact_path(rec.id, "potree")
        )
    except (RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except OSError as exc:
        raise unexpected_error(422, "Potree export failed") from exc
    return {"output_dir": str(metadata_path.parent), "metadata_path": str(metadata_path)}


@router.post("/{reconstruction_id}/mesh", response_model=MeshStatusOut, status_code=202)
def generate_mesh(reconstruction_id: int, db: DBSession = Depends(get_db)):
    try:
        return start_mesh_export(reconstruction_id, db)
    except ValueError as exc:
        _raise_start_error(exc)


@router.get("/{reconstruction_id}/mesh/status", response_model=MeshStatusOut)
def get_mesh_status(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return rec


@router.get("/{reconstruction_id}/mesh")
def download_mesh(
    reconstruction_id: int,
    format: str = Query("glb", pattern="^(glb|obj|mtl)$"),
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.mesh_status != "complete":
        raise HTTPException(status_code=202, detail="Mesh export still in progress")

    path_map = {
        "glb": rec.mesh_glb_path,
        "obj": rec.mesh_obj_path,
        "mtl": rec.mesh_mtl_path,
    }
    mesh_path_raw = path_map[format]
    if not mesh_path_raw:
        raise HTTPException(status_code=404, detail=f"Mesh file ({format}) not found on disk")
    safe_mesh_path = _safe_export_http_path(Path(mesh_path_raw))
    if not safe_mesh_path.exists():
        raise HTTPException(status_code=404, detail=f"Mesh file ({format}) not found on disk")

    media_types = {
        "glb": "model/gltf-binary",
        "obj": "text/plain",
        "mtl": "text/plain",
    }
    return FileResponse(
        safe_mesh_path,
        media_type=media_types[format],
        filename=f"mesh_{reconstruction_id}.{format}",
    )


@router.get("/{reconstruction_id}/download-bundle")
def download_reconstruction_bundle(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=202, detail="Reconstruction still in progress")
    if rec.mesh_status in LIVE_JOB_STATUSES:
        raise HTTPException(status_code=202, detail="Mesh export still in progress")
    if not rec.mesh_glb_path:
        raise HTTPException(status_code=404, detail="GLB mesh file not found on disk")

    glb_path = _safe_owned_http_path(Path(rec.mesh_glb_path))
    if not glb_path.exists():
        raise HTTPException(status_code=404, detail="GLB mesh file not found on disk")

    thumb_path: Path | None = None
    if rec.thumb_path:
        thumb_path = _safe_owned_http_path(Path(rec.thumb_path), allow_processed=True)
        if not thumb_path.exists():
            thumb_path = None

    georef_path = _reconstruction_artifact_path(rec.id, "mesh_georef.json")
    if not georef_path.exists():
        try:
            geo = _load_geo_transform_for_reconstruction(rec)
            georef_path = _write_mesh_georef(georef_path.parent, rec, geo)
        except Exception as exc:
            raise unexpected_error(422, "Failed to build mesh georef sidecar") from exc

    bundle_dir = _reconstruction_artifact_path(rec.id, "bundle.zip").parent
    bundle_dir.mkdir(parents=True, exist_ok=True)

    thumbnail_name = f"thumbnail{thumb_path.suffix.lower() or '.jpg'}" if thumb_path else None
    files = {
        "glb": "mesh.glb",
        "thumbnail": thumbnail_name,
        "mesh_georef": "mesh_georef.json",
        "metadata": "metadata.json",
    }
    metadata = _bundle_metadata(rec, files)

    # Every request builds into its own file and deletes it once the body is sent.
    # One fixed bundle path let a second download truncate the archive an earlier
    # one was still streaming, and left a half-written zip behind after a crash
    # (#684). No os.replace: on Windows it fails while a FileResponse holds the
    # target open (#653).
    with tempfile.NamedTemporaryFile(
        prefix=f".reconstruction_{rec.id}_bundle.", suffix=".zip", dir=bundle_dir, delete=False
    ) as temporary_file:
        bundle_path = Path(temporary_file.name)
    try:
        with zipfile.ZipFile(bundle_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.write(glb_path, "mesh.glb")
            if thumb_path and thumbnail_name:
                zf.write(thumb_path, thumbnail_name)
            zf.write(georef_path, "mesh_georef.json")
            zf.writestr("metadata.json", json.dumps(metadata, indent=2, sort_keys=True))
    except BaseException:
        bundle_path.unlink(missing_ok=True)
        raise

    return FileResponse(
        bundle_path,
        media_type="application/zip",
        filename=f"reconstruction_{reconstruction_id}_bundle.zip",
        background=BackgroundTask(bundle_path.unlink, missing_ok=True),
    )


@router.post(
    "/{reconstruction_id}/render-video",
    response_model=FlythroughStatusOut,
    status_code=202,
)
def render_video(
    reconstruction_id: int,
    body: RenderVideoIn,
    db: DBSession = Depends(get_db),
):
    keyframes = [frame.model_dump() for frame in body.keyframes]
    try:
        return start_flythrough_render(
            reconstruction_id,
            db,
            keyframes,
            fps=body.fps,
            width=body.width,
            height=body.height,
        )
    except ValueError as exc:
        _raise_start_error(exc)


@router.get("/{reconstruction_id}/flythrough/status", response_model=FlythroughStatusOut)
def get_flythrough_status(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return rec


@router.get("/{reconstruction_id}/flythrough")
def download_flythrough(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.flythrough_status != "complete":
        raise HTTPException(status_code=202, detail="Flythrough render still in progress")

    canonical = _reconstruction_artifact_path(rec.id, "flythrough.mp4")
    if not canonical.exists():
        raise HTTPException(status_code=404, detail="Flythrough file not found on disk")

    return FileResponse(
        canonical,
        media_type="video/mp4",
        filename=f"flythrough_{reconstruction_id}.mp4",
    )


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


@router.get("/{reconstruction_id}/geo-transform", responses={200: {"model": GeoTransform}})
def get_geo_transform(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if not rec.geo_transform:
        raise HTTPException(status_code=404, detail="Geo-transform not yet available")
    try:
        return json.loads(rec.geo_transform)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=500, detail="Stored geo-transform data is malformed"
        ) from exc


SceneCoordinate = Annotated[float, Field(ge=-1e9, le=1e9)]


class SurfaceHeightsIn(BaseModel):
    """Points in the splat's own frame, as the viewer reports them."""

    points: list[tuple[SceneCoordinate, SceneCoordinate, SceneCoordinate]] = Field(
        max_length=MAX_QUERY_POINTS
    )


class SurfaceHeightsOut(BaseModel):
    """``heights_m`` follows the order of the points; null means no nearby surface data."""

    heights_m: list[float | None]
    median_height_m: float


class SurfacePointIn(BaseModel):
    """A line of sight in the splat's own frame."""

    origin: tuple[SceneCoordinate, SceneCoordinate, SceneCoordinate]
    direction: tuple[SceneCoordinate, SceneCoordinate, SceneCoordinate]

    @field_validator("direction")
    @classmethod
    def _has_length(cls, direction: tuple[float, float, float]):
        if math.hypot(*direction) < 1e-9:
            raise ValueError("direction must not be zero")
        return direction


class SurfacePointOut(BaseModel):
    """``point`` is in the splat's own frame; null means the line meets no surface data."""

    point: tuple[float, float, float] | None


def _surface_and_transform(reconstruction_id: int, db: DBSession) -> tuple[SplatSurface, dict]:
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=422, detail="Reconstruction is not complete")
    try:
        geo = _require_geo_transform(rec.geo_transform, "Measuring surface heights", rec.id)
    except NotGeoreferencedError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if not rec.splat_path:
        raise HTTPException(status_code=404, detail="No splat available")
    splat_path = _safe_owned_http_path(Path(rec.splat_path))
    if not splat_path.exists():
        raise HTTPException(status_code=404, detail="Splat file not found on disk")
    try:
        return load_surface(splat_path, geo), geo
    except SurfaceUnavailableError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        raise unexpected_error(422, "Failed to read surface heights from the splat") from exc


@router.post("/{reconstruction_id}/surface-heights", response_model=SurfaceHeightsOut)
def query_surface_heights(
    reconstruction_id: int, body: SurfaceHeightsIn, db: DBSession = Depends(get_db)
):
    """Surface heights in metres at the ground positions of scene-frame points.

    Each point is moved to map coordinates and only its easting and northing are used:
    the scene's axes are tilted, so no two of them alone name a place on the ground.
    Heights are in the geo-transform's vertical frame (the photos' altitudes, for DJI
    metres above take-off) and come from the trained splat. An empty ``points`` list
    returns only the site's median surface height. Changes nothing; it is a POST because
    an outline's points do not fit in a URL.
    """
    surface, geo = _surface_and_transform(reconstruction_id, db)
    heights = surface.heights(np.array(body.points, dtype=np.float64).reshape(-1, 3), geo)
    return SurfaceHeightsOut(heights_m=heights, median_height_m=surface.median_height_m)


@router.post("/{reconstruction_id}/surface-point", response_model=SurfacePointOut)
def query_surface_point(
    reconstruction_id: int, body: SurfacePointIn, db: DBSession = Depends(get_db)
):
    """Where a line of sight first meets the surface, in scene coordinates.

    Uses the same solid Gaussians as ``surface-heights``, so floaters are passed over, but
    also finds walls and what is visible under an overhang. Changes nothing; it is a POST
    to match ``surface-heights``.
    """
    surface, geo = _surface_and_transform(reconstruction_id, db)
    return SurfacePointOut(
        point=surface.first_hit(np.array(body.origin), np.array(body.direction), geo)
    )


@router.get("/{reconstruction_id}/ortho/status", responses={200: {"model": OrthoStatus}})
def get_ortho_status(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return {
        "id": rec.id,
        "ortho_status": getattr(rec, "ortho_status", None),
        "ortho_error": getattr(rec, "ortho_error", None),
        "ortho_path": getattr(rec, "ortho_path", None),
    }


@router.get("/{reconstruction_id}/ortho")
def download_ortho(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")

    ortho_status = getattr(rec, "ortho_status", None)
    if ortho_status != "complete":
        raise HTTPException(status_code=202, detail="Orthomosaic export still in progress")

    ortho_path_str = getattr(rec, "ortho_path", None)
    if not ortho_path_str:
        raise HTTPException(status_code=404, detail="Orthomosaic file path not recorded")

    canonical = _safe_export_http_path(Path(ortho_path_str))
    if not canonical.exists():
        raise HTTPException(status_code=404, detail="Orthomosaic file not found on disk")

    return FileResponse(
        canonical,
        media_type="image/tiff",
        filename=f"orthomosaic_{reconstruction_id}.tif",
    )


@router.get("/{reconstruction_id}/log")
def get_log(
    reconstruction_id: int,
    limit: int = Query(100, ge=1, le=500),
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    lines = get_rec_log(reconstruction_id)
    return {"lines": lines[-limit:]}


class CleanupOut(BaseModel):
    n_before: int
    n_after: int
    cleaned_path: str
    stats: dict


class CleanupIn(BaseModel):
    opacity_keep_ratio: float | None = Field(default=None, gt=0.0, le=1.0)
    scale_std_threshold: float | None = Field(default=None, gt=0.0)
    outlier_k: int | None = Field(default=None, ge=0)
    outlier_std_threshold: float | None = Field(default=None, gt=0.0)
    target_area_id: int | None = None


@router.post("/{reconstruction_id}/cleanup", response_model=CleanupOut, status_code=201)
def cleanup_splat(
    reconstruction_id: int,
    body: CleanupIn | None = None,
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(
            status_code=422, detail="Reconstruction must be complete before cleanup"
        )
    if not rec.splat_path:
        raise HTTPException(
            status_code=404, detail="No splat file available for this reconstruction"
        )
    src = Path(rec.splat_path)
    if not src.exists():
        raise HTTPException(status_code=404, detail="Splat file not found on disk")

    dst = _reconstruction_artifact_path(rec.id, "splat_cleaned.ply")
    options = body.model_dump(exclude_none=True) if body else {}
    target_area_id = options.pop("target_area_id", None)
    if target_area_id is not None:
        ta = db.query(TargetArea).filter(TargetArea.id == target_area_id).first()
        if not ta:
            raise HTTPException(status_code=404, detail="Target area not found")
        if not ta.geom_geojson:
            raise HTTPException(status_code=422, detail="Target area has no geometry defined")
        # The target area is lon/lat; the splat is in this reconstruction's COLMAP
        # frame, so the crop needs this reconstruction's solved transform (#950).
        try:
            geo = _require_geo_transform(
                rec.geo_transform, "Cropping a splat to a target area", rec.id
            )
        except NotGeoreferencedError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        options["target_area_geojson"] = ta.geom_geojson
        options["geo_transform"] = geo
    try:
        stats, n_before, n_after = cleanup_ply_file(src, dst, **options)
    except Exception as exc:
        raise unexpected_error(422, "Splat cleanup failed") from exc
    return CleanupOut(
        n_before=n_before,
        n_after=n_after,
        cleaned_path=str(dst),
        stats=stats,
    )


@router.get("/{reconstruction_id}/coverage-gaps", responses={200: {"model": list[CoverageGapCell]}})
def get_coverage_gaps(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=404, detail="Reconstruction not complete")
    if not rec.splat_path:
        raise HTTPException(status_code=404, detail="No splat available")

    splat_path = _safe_owned_http_path(Path(rec.splat_path))

    if rec.coverage_gaps_path:
        gaps_path = _safe_owned_http_path(Path(rec.coverage_gaps_path))
        if gaps_path.exists():
            return json.loads(gaps_path.read_text())

    try:
        cells, output_path = compute_coverage_gaps(splat_path, reconstruction_id)
    except Exception as exc:
        raise unexpected_error(422, "Failed to compute coverage gaps") from exc

    rec.coverage_gaps_path = str(output_path)
    try:
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("Failed to persist coverage gaps cache path")
    return cells


# ---- Quality report endpoints ----


def _parse_training_metrics(rec: Reconstruction) -> list[dict] | None:
    if rec.training_metrics:
        try:
            return json.loads(rec.training_metrics)
        except (json.JSONDecodeError, TypeError):
            return None
    return None


def _load_coverage_gaps_from_disk(rec: Reconstruction) -> list[dict] | None:
    if rec.coverage_gaps_path:
        gaps_path = Path(rec.coverage_gaps_path)
        if gaps_path.exists():
            try:
                return json.loads(gaps_path.read_text())
            except (json.JSONDecodeError, OSError):
                return None
    return None


@router.get("/{reconstruction_id}/quality-scorecard", responses={200: {"model": QualityScorecard}})
def get_quality_scorecard(reconstruction_id: int, db: DBSession = Depends(get_db)):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=202, detail="Reconstruction still in progress")

    frames = db.query(ReconstructionFrame).filter(
        ReconstructionFrame.reconstruction_id == reconstruction_id
    ).all()
    training_metrics = _parse_training_metrics(rec)
    coverage_gaps = _load_coverage_gaps_from_disk(rec)

    return build_quality_scorecard(rec, frames, training_metrics, coverage_gaps)


@router.get("/{reconstruction_id}/calibration-drift-report")
def get_calibration_drift_report(reconstruction_id: int, db: DBSession = Depends(get_db)):
    """Return a bounded consistency report from COLMAP's completed sparse model."""
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=202, detail="Reconstruction still in progress")

    sparse_dir = _pick_best_submodel(Path(rec.colmap_dir or "") / "sparse")
    try:
        cameras = list(read_model(sparse_dir).cameras.values()) if rec.colmap_dir else []
    except (OSError, RuntimeError, ValueError):
        cameras = []
    return build_calibration_drift_report(cameras)


@router.post(
    "/{reconstruction_id}/validate-checkpoints",
    responses={200: {"model": CheckpointValidationReport}}
)
def validate_checkpoints(
    reconstruction_id: int,
    body: CheckpointValidationIn,
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(status_code=202, detail="Reconstruction still in progress")

    survey_points = parse_surveyed_points_3d(
        [p.model_dump() for p in body.points]
    )
    result = validate_held_out_checkpoints(rec, survey_points)

    if not result.get("available"):
        raise HTTPException(
            status_code=422,
            detail=result.get("reason", "No surface source available for validation"),
        )

    return result


# ---------------------------------------------------------------------------
# Splat transform: cleanup + compression (Node/npx gated)
# ---------------------------------------------------------------------------

class SplatTransformCleanupIn(BaseModel):
    opacity_floor: float | None = Field(default=0.01, ge=0.0, lt=1.0)
    sh_bands: int | None = Field(default=0, ge=0, le=3)
    decimate: float | None = Field(default=None, gt=0.0, le=1.0)
    morton: bool = True


class SplatTransformCleanupOut(BaseModel):
    cleaned_path: str
    returncode: int
    stdout: str
    stderr: str


@router.post(
    "/{reconstruction_id}/splat-transform-cleanup",
    response_model=SplatTransformCleanupOut,
    status_code=201,
)
def splat_transform_cleanup(
    reconstruction_id: int,
    body: SplatTransformCleanupIn | None = None,
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(
            status_code=422,
            detail="Reconstruction must be complete before cleanup",
        )
    if not rec.splat_path:
        raise HTTPException(status_code=404, detail="No splat file available")
    src = _safe_owned_http_path(Path(rec.splat_path))
    if not src.is_file():
        raise HTTPException(status_code=404, detail="Splat file not found on disk")

    options = (body or SplatTransformCleanupIn()).model_dump()
    dst = _reconstruction_artifact_path(rec.id, "splat_transform_cleaned.ply")

    try:
        result = _splat_transform_cleanup(src, dst, **options)
    except RuntimeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return SplatTransformCleanupOut(
        cleaned_path=str(dst),
        returncode=result.returncode,
        stdout=result.stdout[:5000],
        stderr=result.stderr[:5000],
    )


class SplatTransformCompressIn(BaseModel):
    format: str = Field("spz", pattern=r"^(spz|sog|compressed\.ply)$")
    quality: int | None = Field(default=None, ge=1, le=100, description="SOG SH iterations only")


class SplatTransformCompressOut(BaseModel):
    compressed_path: str
    returncode: int
    stdout: str
    stderr: str


@router.post(
    "/{reconstruction_id}/splat-transform-compress",
    response_model=SplatTransformCompressOut,
    status_code=201,
)
def splat_transform_compress(
    reconstruction_id: int,
    body: SplatTransformCompressIn | None = None,
    db: DBSession = Depends(get_db),
):
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    if rec.status != "complete":
        raise HTTPException(
            status_code=422,
            detail="Reconstruction must be complete before compression",
        )
    if not rec.splat_path:
        raise HTTPException(status_code=404, detail="No splat file available")
    src = _safe_owned_http_path(Path(rec.splat_path))
    if not src.is_file():
        raise HTTPException(status_code=404, detail="Splat file not found on disk")

    fmt = body.format if body else "spz"
    quality = body.quality if body else None
    dst = _reconstruction_artifact_path(rec.id, f"splat_compressed.{fmt}")

    try:
        result = _splat_transform_compress(src, dst, format=fmt, quality=quality)
    except RuntimeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return SplatTransformCompressOut(
        compressed_path=str(dst),
        returncode=result.returncode,
        stdout=result.stdout[:5000],
        stderr=result.stderr[:5000],
    )


@router.get("/splat-transform-available")
def splat_transform_status():
    return _splat_transform_probe()
