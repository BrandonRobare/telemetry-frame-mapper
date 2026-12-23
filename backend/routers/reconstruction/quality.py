"""Coverage gaps, scorecard, calibration drift and checkpoint validation."""

from __future__ import annotations

import json
import logging
from pathlib import Path

from fastapi import Depends, HTTPException
from pydantic import BaseModel, field_validator
from sqlalchemy.orm import Session as DBSession

from ...db.database import get_db
from ...db.models import Reconstruction, ReconstructionFrame
from ...response_schemas import CheckpointValidationReport, CoverageGapCell, QualityScorecard
from ...services.camera_calibration import build_calibration_drift_report
from ...services.colmap_io import _pick_best_submodel, read_model
from ...services.quality_report import (
    build_quality_scorecard,
    parse_surveyed_points_3d,
    validate_held_out_checkpoints,
)
from ...services.reconstruction.splat_artifacts import compute_coverage_gaps
from .._errors import unexpected_error
from ._common import _safe_owned_http_path, subrouter

logger = logging.getLogger(__name__)

router = subrouter()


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
