"""Response models shared by more than one reconstruction route module."""

from __future__ import annotations

import json
from datetime import datetime

from pydantic import BaseModel, field_validator

from ...response_schemas import EffectiveSplatSettings, TrainingMetricPoint
from ...services.job_queue import FinishedReconstructionStatus, LiveReconstructionStatus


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
    started_at: datetime | None = None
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
