"""Flythrough video rendering and download."""

from __future__ import annotations

from fastapi import Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session as DBSession

from ...core.config import get_render_config
from ...db.database import get_db
from ...db.models import Reconstruction
from ...services.reconstruction.flythrough import start_flythrough_render
from ._common import _raise_start_error, _reconstruction_artifact_path, subrouter

router = subrouter()


class FlythroughStatusOut(BaseModel):
    id: int
    flythrough_status: str | None = None
    flythrough_error: str | None = None
    flythrough_path: str | None = None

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
