"""Splat cleanup and compression."""

from __future__ import annotations

from pathlib import Path

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session as DBSession

from ...db.database import get_db
from ...db.models import Reconstruction, TargetArea
from ...services.reconstruction.georef import NotGeoreferencedError, _require_geo_transform
from ...services.splat_cleanup import cleanup_ply_file
from ...services.splat_transform import (
    cleanup_splat as _splat_transform_cleanup,
)
from ...services.splat_transform import (
    compress_splat as _splat_transform_compress,
)
from ...services.splat_transform import (
    splat_transform_available as _splat_transform_probe,
)
from .._errors import unexpected_error
from ._common import _reconstruction_artifact_path, _safe_owned_http_path, subrouter

router = subrouter()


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
