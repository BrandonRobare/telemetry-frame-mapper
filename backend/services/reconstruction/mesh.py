"""SuGaR mesh export and its job."""

from __future__ import annotations

import json
import logging
import threading
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy.orm import Session as DBSession

from backend.db.models import Reconstruction
from backend.services.errors import AlreadyRunningError, NotFoundError
from backend.services.job_queue import LIVE_JOB_STATUSES, MESH_EXPORT, enqueue, mark_complete
from backend.services.reconstruction.georef import _load_geo_transform_for_reconstruction
from backend.services.reconstruction.paths import _reconstruction_export_dir
from backend.services.reconstruction.state import _ERROR_MSG_MAX_CHARS

logger = logging.getLogger(__name__)


def _mesh_georef_metadata(rec: Reconstruction, geo: dict) -> dict:
    return {
        "reconstruction_id": rec.id,
        "session_id": rec.session_id,
        "created_at": datetime.now(UTC).isoformat(),
        "geo_transform": geo,
    }


def _write_mesh_georef(output_dir: Path, rec: Reconstruction, geo: dict) -> Path:
    metadata = _mesh_georef_metadata(rec, geo)
    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / "mesh_georef.json"
    path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    return path


def _embed_glb_extras(glb_path: Path, metadata: dict) -> bool:
    """Best-effort GLB metadata embedding; sidecar remains authoritative."""
    if not glb_path.exists():
        return False
    try:
        from pygltflib import GLTF2  # type: ignore[import]
    except ImportError:
        return False

    try:
        gltf = GLTF2().load(str(glb_path))
        extras = dict(getattr(gltf.asset, "extras", None) or {})
        extras["telemetry_frame_mapper"] = metadata
        gltf.asset.extras = extras
        gltf.save(str(glb_path))
    except Exception:
        logger.warning(
            "Could not embed georeferencing in %s; its sidecar has it", glb_path, exc_info=True
        )
        return False
    return True


def _coerce_mesh_result_paths(result: object, output_dir: Path) -> dict[str, Path]:
    paths: dict[str, Path] = {}
    if isinstance(result, dict):
        for fmt in ("glb", "obj", "mtl"):
            value = result.get(fmt) or result.get(f"{fmt}_path")
            if value:
                paths[fmt] = Path(value)
    elif isinstance(result, (list, tuple)):
        for value in result:
            path = Path(value)
            suffix = path.suffix.lower().lstrip(".")
            if suffix in {"glb", "obj", "mtl"}:
                paths[suffix] = path

    for fmt, filename in {"glb": "mesh.glb", "obj": "mesh.obj", "mtl": "mesh.mtl"}.items():
        candidate = output_dir / filename
        if fmt not in paths and candidate.exists():
            paths[fmt] = candidate

    return paths


def _run_sugar(colmap_dir: Path, splat_path: Path, output_dir: Path) -> dict[str, Path]:
    """Run SuGaR mesh export and return any generated glb/obj/mtl paths."""
    try:
        from sugar_scene import export_mesh as sugar_export_mesh  # type: ignore[import]
    except ImportError:
        try:
            from sugar import export_mesh as sugar_export_mesh  # type: ignore[import]
        except ImportError as exc:
            raise RuntimeError(
                "SuGaR is not installed. SuGaR (https://github.com/Anttwo/SuGaR) has no "
                "pip-installable release and must be installed manually by cloning that "
                "repo. Mesh export is optional; splat viewing and the rest of "
                "reconstruction work fine without it."
            ) from exc

    output_dir.mkdir(parents=True, exist_ok=True)
    try:
        result = sugar_export_mesh(
            colmap_dir=str(colmap_dir),
            splat_path=str(splat_path),
            output_dir=str(output_dir),
            formats=("glb", "obj"),
        )
    except TypeError:
        result = sugar_export_mesh(str(colmap_dir), str(splat_path), str(output_dir))

    paths = _coerce_mesh_result_paths(result, output_dir)
    if "glb" not in paths and "obj" not in paths:
        raise RuntimeError("SuGaR mesh export did not produce a GLB or OBJ file")
    return paths


def _export_mesh_assets(rec: Reconstruction) -> dict[str, Path | None]:
    if rec.status != "complete":
        raise RuntimeError("Reconstruction must be complete before mesh export")
    if not rec.colmap_dir:
        raise RuntimeError("COLMAP workspace not found")
    if not rec.splat_path or not Path(rec.splat_path).exists():
        raise RuntimeError("Splat file not found on disk")

    output_dir = _reconstruction_export_dir(rec.id)
    geo = _load_geo_transform_for_reconstruction(rec)
    georef_path = _write_mesh_georef(output_dir, rec, geo)
    paths = _run_sugar(Path(rec.colmap_dir), Path(rec.splat_path), output_dir)
    metadata = _mesh_georef_metadata(rec, geo)
    if "glb" in paths:
        _embed_glb_extras(paths["glb"], metadata)
    return {
        "glb": paths.get("glb"),
        "obj": paths.get("obj"),
        "mtl": paths.get("mtl"),
        "georef": georef_path,
    }


def start_mesh_export(reconstruction_id: int, db: DBSession) -> Reconstruction:
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if rec is None:
        raise NotFoundError("Reconstruction not found")
    if rec.status != "complete":
        raise ValueError("Reconstruction must be complete before mesh export")
    if rec.mesh_status in LIVE_JOB_STATUSES:
        raise AlreadyRunningError(
            f"Mesh export already running for reconstruction {reconstruction_id}"
        )

    rec.mesh_status = "pending"
    rec.mesh_error = None
    db.commit()
    db.refresh(rec)

    enqueue(MESH_EXPORT, reconstruction_id, priority=5)
    return rec


def _run_mesh_export_job(entry, db, cancel: threading.Event) -> None:
    """Job queue handler for mesh export."""
    reconstruction_id = entry.target_id
    rec = db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).first()
    if rec is None:
        return
    rec.mesh_status = "running"
    rec.mesh_error = None
    db.commit()

    try:
        outputs = _export_mesh_assets(rec)
        rec.mesh_glb_path = str(outputs["glb"]) if outputs["glb"] else None
        rec.mesh_obj_path = str(outputs["obj"]) if outputs["obj"] else None
        rec.mesh_mtl_path = str(outputs["mtl"]) if outputs["mtl"] else None
        rec.mesh_status = "complete"
        rec.mesh_error = None
        db.commit()
        mark_complete(entry.id)
    except Exception as exc:
        db.query(Reconstruction).filter(Reconstruction.id == reconstruction_id).update({
            "mesh_status": "failed",
            "mesh_error": str(exc)[:_ERROR_MSG_MAX_CHARS],
        })
        db.commit()
        raise
