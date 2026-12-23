"""Path confinement and error mapping shared by the reconstruction routes."""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session as DBSession

from ...core.config import get_config
from ...core.paths import confine_path
from ...db.database import get_db
from ...db.models import Reconstruction
from ...services.errors import AlreadyRunningError, NotFoundError


def subrouter() -> APIRouter:
    """A router for one subresource; each carries the full prefix so route paths stay whole."""
    return APIRouter(prefix="/reconstruction", tags=["reconstruction"])


def get_reconstruction_or_404(
    reconstruction_id: int, db: DBSession = Depends(get_db)
) -> Reconstruction:
    """Look up the reconstruction a route names.

    Routes with a query or body call this themselves: as their dependency it would
    answer 404 before their input is validated.
    """
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Reconstruction not found")
    return rec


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


def _raise_start_error(exc: ValueError) -> None:
    status = {NotFoundError: 404, AlreadyRunningError: 409}.get(type(exc), 422)
    raise HTTPException(status_code=status, detail=str(exc)) from exc
