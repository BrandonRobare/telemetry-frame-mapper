"""Mesh export, download and the mesh bundle."""

from __future__ import annotations

import json
import tempfile
import zipfile
from pathlib import Path

from fastapi import Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session as DBSession
from starlette.background import BackgroundTask

from ...db.database import get_db
from ...db.models import Reconstruction
from ...services.job_queue import LIVE_JOB_STATUSES
from ...services.reconstruction.georef import _load_geo_transform_for_reconstruction
from ...services.reconstruction.mesh import _write_mesh_georef, start_mesh_export
from .._errors import unexpected_error
from ._common import (
    _raise_start_error,
    _reconstruction_artifact_path,
    _safe_export_http_path,
    _safe_owned_http_path,
    subrouter,
)

router = subrouter()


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


class MeshStatusOut(BaseModel):
    id: int
    mesh_status: str | None = None
    mesh_error: str | None = None
    mesh_glb_path: str | None = None
    mesh_obj_path: str | None = None
    mesh_mtl_path: str | None = None

    model_config = {"from_attributes": True}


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
