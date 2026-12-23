"""The geo-transform and what needs map coordinates: surface queries and orthomosaic."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Annotated

import numpy as np
from fastapi import Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session as DBSession

from ...db.database import get_db
from ...db.models import Reconstruction
from ...response_schemas import GeoTransform, OrthoStatus
from ...services.reconstruction.georef import NotGeoreferencedError, _require_geo_transform
from ...services.surface_heights import (
    MAX_QUERY_POINTS,
    SplatSurface,
    SurfaceUnavailableError,
    load_surface,
)
from .._errors import unexpected_error
from ._common import _safe_export_http_path, _safe_owned_http_path, subrouter

router = subrouter()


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
