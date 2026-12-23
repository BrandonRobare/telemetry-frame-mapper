"""Register the reconstruction job handlers with the queue."""

from __future__ import annotations

from backend.services.job_queue import (
    FLYTHROUGH_RENDER,
    MESH_EXPORT,
    RECONSTRUCTION,
    SEMANTIC_LABELING,
    SESSION_COMPARISON,
    register_handler,
)
from backend.services.reconstruction.comparisons import _run_comparison_job
from backend.services.reconstruction.flythrough import _run_flythrough_job
from backend.services.reconstruction.mesh import _run_mesh_export_job
from backend.services.reconstruction.pipeline import _run_pipeline
from backend.services.reconstruction.semantic import _run_semantic_job

# Register job queue handlers at import time so they're available when
# the worker drains the queue.
register_handler(RECONSTRUCTION, _run_pipeline)
register_handler(MESH_EXPORT, _run_mesh_export_job)
register_handler(FLYTHROUGH_RENDER, _run_flythrough_job)
register_handler(SEMANTIC_LABELING, _run_semantic_job)
register_handler(SESSION_COMPARISON, _run_comparison_job)
