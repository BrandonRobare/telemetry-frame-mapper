"""Where a reconstruction's exported files live."""

from __future__ import annotations

from pathlib import Path

from backend.core.config import AppConfig, get_config


def _reconstruction_export_dir(reconstruction_id: int) -> Path:
    cfg = get_config()
    return Path(cfg.exports_dir) / str(reconstruction_id)


def rec_log_path(reconstruction_id: int, cfg: AppConfig) -> Path:
    """A run's saved log. Kept out of exports/: logs can hold local paths."""
    return Path(cfg.data_dir) / "run_logs" / f"{reconstruction_id}.log"


def _splat_output_path(reconstruction_id: int) -> Path:
    """Where a reconstruction's splat.ply lands, whether trained here or by a remote worker."""
    return _reconstruction_export_dir(reconstruction_id) / "splat.ply"


def _splat_thumbnail_path(reconstruction_id: int) -> Path:
    return Path(get_config().processed_dir) / "thumbs" / f"splat_{reconstruction_id}.jpg"


def _lod_paths(splat_path: Path) -> tuple[Path, Path]:
    """Return the (preview, medium) LOD paths that sit beside ``splat_path``."""
    return (
        splat_path.with_name(splat_path.stem + "_preview.ply"),
        splat_path.with_name(splat_path.stem + "_medium.ply"),
    )
