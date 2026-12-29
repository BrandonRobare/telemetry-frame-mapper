"""Splat, point-cloud and Potree outputs."""

from __future__ import annotations

from pathlib import Path

from fastapi import Depends, HTTPException, Query
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session as DBSession

from ...core.config import get_config
from ...db.database import get_db
from ...db.models import Reconstruction
from ...services.reconstruction.georef import DamagedGeoTransformError
from ...services.reconstruction.pointcloud import _export_point_cloud
from .._errors import unexpected_error
from ..images import stored_picture_response
from ._common import (
    _reconstruction_artifact_path,
    _safe_export_http_path,
    _safe_owned_http_path,
    get_reconstruction_or_404,
    subrouter,
)

router = subrouter()


@router.get("/{reconstruction_id}/thumbnail", response_class=FileResponse)
def get_thumbnail(rec: Reconstruction = Depends(get_reconstruction_or_404)):
    """The still rendered when the run finished; the path comes from the row alone."""
    stored = Path(rec.thumb_path or "")
    # Older versions stored it relative, as processed/thumbs/splat_1.jpg.
    if stored.parts[:1] == ("processed",):
        processed = Path(get_config().processed_dir).resolve()
        stored = processed.joinpath(*stored.parts[1:])
        if ".." in stored.parts or not stored.resolve().is_relative_to(processed):
            raise HTTPException(status_code=404, detail="Thumbnail not found")
    return stored_picture_response(
        str(stored), "Thumbnail not found", "Thumbnail is not a JPEG or PNG"
    )


@router.get("/{reconstruction_id}/splat")
def download_splat(
    reconstruction_id: int,
    lod: str = Query("full", pattern="^(full|medium|preview)$"),
    db: DBSession = Depends(get_db),
):
    rec = get_reconstruction_or_404(reconstruction_id, db)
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


def ensure_pointcloud(rec: Reconstruction, ext: str) -> Path:
    """Only owner actions may start a point-cloud export."""
    canonical = _reconstruction_artifact_path(rec.id, f"pointcloud.{ext}")

    if not canonical.is_file():
        if not rec.colmap_dir:
            raise HTTPException(status_code=404, detail="COLMAP workspace not found")
        if not rec.splat_path or not Path(rec.splat_path).exists():
            raise HTTPException(status_code=404, detail="Splat file not found on disk")
        splat = _safe_owned_http_path(Path(rec.splat_path), allow_processed=True)
        try:
            _export_point_cloud(
                Path(rec.colmap_dir),
                splat,
                canonical,
                laz_backend=(ext == "laz"),
            )
        except DamagedGeoTransformError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            raise unexpected_error(422, "Failed to export point cloud") from exc
    return canonical


@router.get("/{reconstruction_id}/pointcloud")
def download_pointcloud(
    reconstruction_id: int,
    format: str = Query("las", pattern="^(las|laz)$"),
    db: DBSession = Depends(get_db),
):
    rec = get_reconstruction_or_404(reconstruction_id, db)
    if rec.status != "complete":
        raise HTTPException(status_code=202, detail="Reconstruction still in progress")

    ext = "laz" if format == "laz" else "las"
    canonical = ensure_pointcloud(rec, ext)
    if ext == "las" and rec.pointcloud_path != str(canonical):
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
def generate_potree_export(rec: Reconstruction = Depends(get_reconstruction_or_404)):
    """Convert an already-generated LAS/LAZ point cloud for Potree hosting."""
    from ...services.potree_export import export_potree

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
