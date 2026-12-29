from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_config
from ..db.database import get_db
from ..db.models import Image, JobQueueEntry, Reconstruction, SessionComparison
from ..response_schemas import ComparisonDiff
from ..services.artifact_cleanup import remove_artifacts
from ..services.delete_guard import commit_delete
from ..services.errors import NotFoundError
from ..services.job_queue import LIVE_JOB_STATUSES, SESSION_COMPARISON
from ..services.reconstruction.comparisons import (
    ALIGNMENT_WARNING,
    diff_to_geojson,
    start_session_comparison,
)
from ..services.reconstruction.georef import placement_warning

router = APIRouter(prefix="/comparisons", tags=["comparisons"])


class ComparisonIn(BaseModel):
    session_a_id: int
    session_b_id: int
    reconstruction_a_id: int
    reconstruction_b_id: int
    voxel_size_m: float = Field(default=0.5, gt=0)


class ComparisonOut(BaseModel):
    id: int
    session_a_id: int
    session_b_id: int
    reconstruction_a_id: int
    reconstruction_b_id: int
    status: str
    diff_path: str | None = None
    error_msg: str | None = None
    created_at: datetime
    completed_at: datetime | None = None

    model_config = {"from_attributes": True}


def _comparison_or_404(comparison_id: int, db: DBSession) -> SessionComparison:
    comparison = db.query(SessionComparison).filter(SessionComparison.id == comparison_id).first()
    if not comparison:
        raise HTTPException(status_code=404, detail="Comparison not found")
    return comparison


def _capture_date(session_id: int, db: DBSession) -> str | None:
    """The day of the session's first photo, on the camera's clock if its zone is unknown."""
    first = (
        db.query(Image)
        .filter(Image.session_id == session_id, Image.timestamp.isnot(None))
        .order_by(Image.timestamp)
        .first()
    )
    return first.timestamp_iso[:10] if first else None


def _load_complete_diff(comparison: SessionComparison, db: DBSession) -> dict:
    if comparison.status != "complete":
        raise HTTPException(status_code=202, detail="Comparison still in progress")
    if not comparison.diff_path:
        raise HTTPException(status_code=404, detail="Comparison diff not available")
    path = Path(comparison.diff_path)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Comparison diff file not found on disk")
    tilt = placement_warning(
        db.get(Reconstruction, comparison.reconstruction_a_id),
        db.get(Reconstruction, comparison.reconstruction_b_id),
    )
    # Added on reading, so that comparisons saved before these existed have them too.
    return {
        "point_source": None,
        **json.loads(path.read_text(encoding="utf-8")),
        "warning": f"{ALIGNMENT_WARNING} {tilt}" if tilt else ALIGNMENT_WARNING,
        "captured_a": _capture_date(comparison.session_a_id, db),
        "captured_b": _capture_date(comparison.session_b_id, db),
    }


@router.post("", response_model=ComparisonOut, status_code=201)
def create_comparison(body: ComparisonIn, db: DBSession = Depends(get_db)):
    try:
        return start_session_comparison(
            body.session_a_id,
            body.session_b_id,
            body.reconstruction_a_id,
            body.reconstruction_b_id,
            db,
            voxel_size_m=body.voxel_size_m,
        )
    except NotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("", response_model=list[ComparisonOut])
def list_comparisons(db: DBSession = Depends(get_db)):
    return db.query(SessionComparison).order_by(SessionComparison.id.desc()).all()


@router.get("/{comparison_id}", response_model=ComparisonOut)
def get_comparison(comparison_id: int, db: DBSession = Depends(get_db)):
    return _comparison_or_404(comparison_id, db)


@router.delete("/{comparison_id}")
def delete_comparison(comparison_id: int, db: DBSession = Depends(get_db)):
    """Delete a comparison and its diff, which unblocks deleting what it compared (#945)."""
    comparison = _comparison_or_404(comparison_id, db)
    live_job = db.query(JobQueueEntry).filter(
        JobQueueEntry.job_type == SESSION_COMPARISON,
        JobQueueEntry.target_id == comparison.id,
        JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
    ).first()
    if live_job is not None:
        raise HTTPException(
            status_code=409,
            detail=f"Comparison {comparison_id} is still queued or running; delete it once "
            "it has finished",
        )
    cfg = get_config()
    paths = [Path(cfg.exports_dir) / "comparisons" / str(comparison.id)]
    if comparison.diff_path:
        paths.append(Path(comparison.diff_path))
    db.delete(comparison)
    # Rows first, files second: a refused commit leaves the diff in place.
    commit_delete(db, f"Comparison {comparison_id}")
    remove_artifacts(paths, cfg)
    return {"ok": True}


@router.get("/{comparison_id}/diff", responses={200: {"model": ComparisonDiff}})
def get_diff(comparison_id: int, db: DBSession = Depends(get_db)):
    comparison = _comparison_or_404(comparison_id, db)
    return _load_complete_diff(comparison, db)


@router.get("/{comparison_id}/diff.geojson")
def get_diff_geojson(comparison_id: int, db: DBSession = Depends(get_db)):
    comparison = _comparison_or_404(comparison_id, db)
    geojson = diff_to_geojson(_load_complete_diff(comparison, db))
    return JSONResponse(
        geojson,
        media_type="application/geo+json",
        headers={
            "Content-Disposition": f'attachment; filename="comparison_{comparison_id}.geojson"'
        },
    )


def _diff_metrics(diff: dict) -> dict:
    new_cells = diff.get("new", []) or []
    removed_cells = diff.get("removed", []) or []

    def volume(cells):
        return sum(float(c.get("size", 0) or 0) ** 3 for c in cells)

    def area(cells):
        return sum(float(c.get("size", 0) or 0) ** 2 for c in cells)

    return {
        "new_count": len(new_cells),
        "removed_count": len(removed_cells),
        "new_volume_m3": volume(new_cells),
        "removed_volume_m3": volume(removed_cells),
        "net_volume_m3": volume(new_cells) - volume(removed_cells),
        "changed_area_m2": area(new_cells) + area(removed_cells),
        "alignment": diff.get("alignment") or {"method": "none", "status": "not_applied"},
    }


@router.get("/{comparison_id}/metrics")
def get_comparison_metrics(comparison_id: int, db: DBSession = Depends(get_db)):
    comparison = _comparison_or_404(comparison_id, db)
    return _diff_metrics(_load_complete_diff(comparison, db))
