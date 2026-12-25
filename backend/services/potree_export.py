from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from backend.core.paths import confine_path

from ..core.config import get_config

# Ceiling for one conversion; a converter still running after this is hung.
_CONVERT_TIMEOUT_S = 4 * 60 * 60


def _converter_path() -> str:
    configured = os.environ.get("POTREE_CONVERTER")
    converter = configured or shutil.which("PotreeConverter")
    if converter and (configured is None or Path(converter).is_file() or shutil.which(converter)):
        return converter
    raise RuntimeError(
        "PotreeConverter is not available. Install PotreeConverter and add it to PATH, "
        "or set POTREE_CONVERTER to its executable path."
    )


def export_potree(source_path: Path, output_dir: Path) -> Path:
    """Convert an existing LAS/LAZ file into a Potree-compatible output directory."""
    exports_root = Path(get_config().exports_dir)
    try:
        source_path = confine_path(source_path, exports_root, allow_root=True)
        output_dir = confine_path(output_dir, exports_root, allow_root=True)
    except ValueError as exc:
        raise ValueError("Potree paths must be inside the exports directory") from exc
    if source_path.suffix.lower() not in {".las", ".laz"}:
        raise ValueError("Potree export requires a LAS or LAZ point cloud")
    if not source_path.is_file():
        raise ValueError("LAS point cloud file not found on disk")

    metadata_path = output_dir / "metadata.json"
    if metadata_path.is_file():
        return metadata_path

    converter = _converter_path()
    output_dir.parent.mkdir(parents=True, exist_ok=True)
    # metadata.json marks a finished conversion, so build elsewhere and publish with one
    # rename. The staged folder keeps the final name.
    with tempfile.TemporaryDirectory(dir=output_dir.parent, prefix=".potree.") as staging:
        staged = Path(staging) / output_dir.name
        staged.mkdir()
        try:
            result = subprocess.run(
                [converter, str(source_path), "-o", str(staged)],
                capture_output=True,
                text=True,
                check=False,
                timeout=_CONVERT_TIMEOUT_S,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(
                f"PotreeConverter did not finish within {_CONVERT_TIMEOUT_S} seconds"
            ) from exc
        if result.returncode:
            detail = (result.stderr or result.stdout).strip()
            raise RuntimeError(
                f"PotreeConverter failed: {detail or f'exit code {result.returncode}'}"
            )
        if not (staged / "metadata.json").is_file():
            raise RuntimeError("PotreeConverter finished without creating metadata.json")
        if output_dir.exists() and not metadata_path.is_file():
            shutil.rmtree(output_dir)
        try:
            os.replace(staged, output_dir)
        except OSError:
            if not metadata_path.is_file():  # otherwise another request published first
                raise
    return metadata_path
