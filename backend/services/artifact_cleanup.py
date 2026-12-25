from __future__ import annotations

import logging
import re
import shutil
from collections.abc import Iterable
from pathlib import Path

from sqlalchemy.orm import Session as DBSession

from backend.core.config import AppConfig
from backend.core.paths import confine_path
from backend.db.models import Image, Reconstruction
from backend.db.models import Session as SessionModel
from backend.services.reconstruction.paths import rec_log_path

logger = logging.getLogger(__name__)


def _configured_roots(cfg: AppConfig) -> tuple[Path, ...]:
    return (
        Path(cfg.processed_dir).resolve(),
        Path(cfg.exports_dir).resolve(),
        Path(cfg.data_dir).resolve(),
    )


def _is_relative_to_any(path: Path, roots: tuple[Path, ...]) -> bool:
    for root in roots:
        try:
            confine_path(path, root, allow_root=True)
        except (OSError, RuntimeError, ValueError):
            continue
        return True
    return False


def _remove_path(path: Path, roots: tuple[Path, ...]) -> bool:
    if not _is_relative_to_any(path, roots) or not path.exists():
        return False
    if path.is_dir():
        shutil.rmtree(path)
    else:
        path.unlink()
    return True


def reconstruction_artifact_paths(rec: Reconstruction, cfg: AppConfig) -> list[Path]:
    """List the on-disk artifacts a reconstruction owns, while its row is still loaded."""
    candidate_values = [
        rec.colmap_dir,
        rec.splat_path,
        rec.splat_preview_path,
        rec.splat_medium_path,
        rec.thumb_path,
        rec.pointcloud_path,
        rec.mesh_glb_path,
        rec.mesh_obj_path,
        rec.mesh_mtl_path,
        rec.flythrough_path,
        rec.coverage_gaps_path,
    ]
    paths = [Path(value) for value in candidate_values if value]
    paths.append(Path(cfg.exports_dir) / str(rec.id))
    paths.append(rec_log_path(rec.id, cfg))
    return paths


def session_artifact_paths(
    session_id: int,
    images: list[Image],
    reconstructions: list[Reconstruction],
    cfg: AppConfig,
) -> list[Path]:
    """List the thumbnails and reconstruction artifacts a session owns."""
    paths = [path for rec in reconstructions for path in reconstruction_artifact_paths(rec, cfg)]
    paths.extend(Path(img.thumb_path) for img in images if img.thumb_path)
    paths.append(Path(cfg.processed_dir) / str(session_id) / "thumbs")
    paths.append(Path(cfg.data_dir) / "tesla_scenes" / str(session_id))
    return paths


def remove_artifacts(paths: Iterable[Path], cfg: AppConfig) -> list[str]:
    """Remove artifacts whose rows were already deleted and committed, within app storage.

    Deletes remove rows first and files second (#945), so a failure here leaves an
    orphaned file on disk, never a row pointing at a missing one. Each failure is
    logged and the remaining paths are still removed.
    """
    roots = _configured_roots(cfg)
    removed: list[str] = []
    seen: set[Path] = set()
    for path in sorted(paths, key=lambda p: len(p.parts), reverse=True):
        resolved = path.resolve() if path.exists() else path.absolute()
        if resolved in seen:
            continue
        seen.add(resolved)
        try:
            if _remove_path(path, roots):
                removed.append(str(resolved))
        except OSError as exc:
            logger.warning("Could not remove %s after deleting its record: %s", resolved, exc)
    return removed


def owned_upload_dir(folder: Path, cfg: AppConfig) -> Path | None:
    """Return *folder* resolved if it is an app-owned browser upload copy (#1008).

    Folders the user imported in place never match: only a real directory named
    ``imports/browser_imports/<32-hex upload id>`` is app-owned.
    """
    if not re.fullmatch(r"[0-9a-f]{32}", folder.name) or folder.is_symlink():
        return None
    root = Path(cfg.imports_dir) / "browser_imports"
    try:
        owned = confine_path(folder, root, reject_aliases=True)
    except (OSError, RuntimeError, ValueError):
        return None
    if owned.parent != root.resolve() or not owned.is_dir():
        return None
    return owned


def upload_is_referenced(upload_id: str, db: DBSession) -> bool:
    """True if any session folder or image path mentions this upload id.

    Deliberately looser than a path comparison: the id is a random UUID, so a match
    anywhere (a subfolder import, Windows separators, another spelling or an earlier
    location of the imports directory) means the files may still be in use.
    """
    return any(
        db.query(column).filter(column.icontains(upload_id)).first() is not None
        for column in (SessionModel.folder_path, Image.filepath)
    )


def remove_browser_upload(folder_path: str | None, db: DBSession, cfg: AppConfig) -> bool:
    """Remove a browser upload's app-owned copy once no session or image uses it (#1008).

    Call after the delete commits.
    """
    if not folder_path:
        return False
    owned = owned_upload_dir(Path(folder_path), cfg)
    if owned is None or upload_is_referenced(owned.name, db):
        return False
    try:
        shutil.rmtree(owned)
    except OSError as exc:
        logger.warning("Could not remove browser upload %s: %s", owned, exc)
        return False
    return True
