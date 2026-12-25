"""Post-process 3DGS PLYs with the locally installed, pinned splat-transform CLI.

Install once with ``npm ci --prefix tools/splat-transform``. Keep runtime calls
offline and publish only validated results, including when retrying an export.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

import numpy as np

from .ply_io import ply_property_names

logger = logging.getLogger(__name__)

SPLAT_TRANSFORM_PACKAGE = "@playcanvas/splat-transform"
SPLAT_TRANSFORM_TOOL_DIR = Path(__file__).resolve().parents[2] / "tools" / "splat-transform"
SPLAT_TRANSFORM_INSTALL_HINT = (
    "Install the locked splat-transform CLI with `npm ci --prefix tools/splat-transform` "
    "(Node.js >= 22), then restart the backend."
)
_EXACT_VERSION = re.compile(r"\d+\.\d+\.\d+")


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _pinned_version() -> str | None:
    """The exact version pinned in the tool directory's package.json (never a range)."""
    deps = _read_json(SPLAT_TRANSFORM_TOOL_DIR / "package.json").get("dependencies")
    version = deps.get(SPLAT_TRANSFORM_PACKAGE) if isinstance(deps, dict) else None
    if isinstance(version, str) and _EXACT_VERSION.fullmatch(version):
        return version
    return None


def _installed_version() -> str | None:
    installed = SPLAT_TRANSFORM_TOOL_DIR / "node_modules" / SPLAT_TRANSFORM_PACKAGE
    version = _read_json(installed / "package.json").get("version")
    return version if isinstance(version, str) else None


@lru_cache(maxsize=1)
def _node_version(node_path: str) -> str | None:
    try:
        result = subprocess.run(
            [node_path, "--version"], capture_output=True, text=True, timeout=5, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        logger.warning("Could not probe Node.js", exc_info=True)
        return None
    return result.stdout.strip() if result.returncode == 0 else None


def splat_transform_available() -> dict[str, object]:
    """Cache the Node version but recheck PATH and the local install on every call."""
    node_path = shutil.which("node")
    npx_path = shutil.which("npx")
    version = _node_version(node_path) if node_path else None
    major = re.match(r"v(\d+)\.", version or "")
    executable = "splat-transform.cmd" if os.name == "nt" else "splat-transform"
    binary = SPLAT_TRANSFORM_TOOL_DIR / "node_modules" / ".bin" / executable
    pinned = _pinned_version()
    installed = _installed_version()
    reason = None
    if not major or int(major[1]) < 22 or npx_path is None:
        reason = "splat-transform requires Node.js (>= 22) and npx on PATH."
    elif pinned is None:
        reason = "tools/splat-transform/package.json does not pin an exact splat-transform version."
    elif installed != pinned or not binary.is_file() or not os.access(binary, os.X_OK):
        reason = (
            f"splat-transform {pinned} is not installed"
            + (f" (found {installed})" if installed and installed != pinned else "")
            + f". {SPLAT_TRANSFORM_INSTALL_HINT}"
        )
    return {
        "available": reason is None,
        "node_path": node_path,
        "npx_path": npx_path,
        "version": version,
        "pinned_version": pinned,
        "installed_version": installed,
        "reason": reason,
    }


def clear_splat_transform_cache() -> None:
    _node_version.cache_clear()


def _run_splat_transform(args: list[str], *, timeout: int = 300) -> subprocess.CompletedProcess:
    """Use absolute paths. The working directory selects the locked local package."""
    probe = splat_transform_available()
    if not probe["available"]:
        raise RuntimeError(
            str(probe.get("reason") or "")
            or "splat-transform requires Node.js (>= 22) and npx on PATH. "
            + SPLAT_TRANSFORM_INSTALL_HINT
        )
    pinned = _pinned_version()
    if pinned is None:
        raise RuntimeError(
            "tools/splat-transform/package.json does not pin an exact splat-transform version."
        )
    npx = str(probe["npx_path"])
    cmd = [npx, "--no-install", "--offline", f"{SPLAT_TRANSFORM_PACKAGE}@{pinned}", *args]
    logger.debug("Running: %s", " ".join(cmd))
    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            cwd=str(SPLAT_TRANSFORM_TOOL_DIR),
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"splat-transform timed out after {timeout}s") from exc
    except OSError as exc:
        raise RuntimeError(
            f"Cannot launch splat-transform. {SPLAT_TRANSFORM_INSTALL_HINT}"
        ) from exc
    if result.returncode != 0:
        raise RuntimeError(
            (result.stderr or "").strip()[:5000]
            or f"splat-transform exited {result.returncode}"
        )
    return result


@contextmanager
def _staged_output(src: Path, dst: Path) -> Iterator[Path]:
    """An unused filename on the destination filesystem preserves the format suffix."""
    if src.suffix.lower() != ".ply" or src.resolve() == dst.resolve():
        raise RuntimeError("splat-transform requires a PLY input and a separate output.")
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dst.parent, prefix=".splat-") as directory:
            staged = Path(directory).absolute() / dst.name
            yield staged
            staged.replace(dst)
    except OSError as exc:
        raise RuntimeError("Could not read or save the splat-transform output.") from exc


def _normalize_cleanup_ply(path: Path) -> None:
    """Restore INRIA order on the staged file, without loading the whole scene.

    PlayCanvas writes rotation, scale and opacity ahead of SH, and normals
    last. Only accept a permutation of the exact all-float layout we emit.
    The permutation preserves both header length and vertex stride. The CLI
    copies the input's header comments, which are kept.
    """
    invalid = "splat-transform produced an invalid or incomplete 3DGS PLY."
    with path.open("r+b") as stream:
        header, marker, _ = stream.read(65536).partition(b"end_header\n")
        all_lines = header.splitlines(keepends=True)
        comments = [line for line in all_lines if line.startswith(b"comment ")]
        lines = [line for line in all_lines if not line.startswith(b"comment ")]
        if not marker or len(lines) < 3 or lines[:2] != [
            b"ply\n", b"format binary_little_endian 1.0\n",
        ]:
            raise RuntimeError(invalid)
        count = re.fullmatch(rb"element vertex (\d+)\n", lines[2])
        if not count:
            raise RuntimeError(invalid)
        n = int(count[1])
        if n == 0:
            raise RuntimeError("No Gaussians survived cleanup. Try a lower opacity floor.")

        properties = lines[3:]
        for degree in range(4):
            expected = [f"property float {name}\n".encode() for name in ply_property_names(degree)]
            if sorted(properties) == sorted(expected):
                break
        else:
            raise RuntimeError(invalid)

        row_size = len(properties) * 4
        if path.stat().st_size != len(header) + len(marker) + n * row_size:
            raise RuntimeError(invalid)
        order = [properties.index(field) for field in expected]
        stream.seek(0)
        stream.writelines([*lines[:2], *comments, lines[2], *expected, marker])
        while data := stream.read(16384 * row_size):
            rows = np.frombuffer(data, dtype="<f4").reshape(-1, len(properties))
            stream.seek(-len(data), os.SEEK_CUR)
            stream.write(rows[:, order].tobytes())


def cleanup_splat(
    src: Path,
    dst: Path,
    *,
    opacity_floor: float | None = 0.01,
    sh_bands: int | None = 0,
    decimate: float | None = None,
    morton: bool = True,
) -> subprocess.CompletedProcess:
    """Filter invalid rows, optionally limit opacity/SH, reorder and simplify."""
    if dst.suffix != ".ply" or dst.name.endswith(".compressed.ply"):
        raise RuntimeError("Cleanup requires a standard .ply output.")
    # Automatic WebGPU selection fails on machines without a Vulkan or Metal adapter.
    # Decimated output otherwise names its column opacity_linear, which no PLY
    # reader here knows. Merged opacities above 1 are clamped.
    flags = ["--ply-logit-opacity"]
    if decimate is not None:
        flags += ["-g", "cpu"]
    args = [*flags, str(src.absolute()), "-N"]
    # The CLI compares this against linear opacity.
    if opacity_floor is not None and opacity_floor != 0:
        if not 0 < opacity_floor < 1:
            raise RuntimeError("opacity_floor must be at least 0 and less than 1.")
        args += ["-V", f"opacity,gte,{opacity_floor}"]
    if sh_bands is not None:
        args += ["-H", str(sh_bands)]
    if morton:
        args.append("-m")
    if decimate is not None:
        # Decimation writes directly to the output and must be the final action.
        args += ["-d", f"{100 * decimate:.15g}%"]
    with _staged_output(src, dst) as staged:
        result = _run_splat_transform([*args, str(staged)])
        _normalize_cleanup_ply(staged)
    return result


def compress_splat(
    src: Path,
    dst: Path,
    format: str = "spz",
    *,
    quality: int | None = None,
) -> subprocess.CompletedProcess:
    """Export SPZ, SOG or compressed PLY. Only SOG supports SH iterations."""
    if format not in ("spz", "sog", "compressed.ply") or not dst.name.endswith(f".{format}"):
        raise RuntimeError("Compression requires a matching .spz, .sog or .compressed.ply output.")
    # The CLI's default SOG format 3 needs a viewer that supports it.
    flags = ["-g", "cpu", "--sog-version", "2"] if format == "sog" else []
    if quality is not None:
        if format != "sog":
            raise RuntimeError("quality sets SH iterations and is only supported for SOG.")
        flags += ["-i", str(quality)]

    with _staged_output(src, dst) as staged:
        result = _run_splat_transform([*flags, str(src.absolute()), str(staged)])
        # --info alone can succeed on a truncated file with an intact header. Use -N
        # to force a full decode before replacing a previous export.
        info = _run_splat_transform([str(staged), "-N", "--info", "json", "null"])
        try:
            metadata = json.loads(info.stdout)
        except ValueError as exc:
            raise RuntimeError("Could not verify compressed splat metadata.") from exc
        if not isinstance(metadata, dict) or metadata.get("gaussian") is not True:
            raise RuntimeError("Could not verify compressed splat metadata.")
        count = metadata.get("numGaussians")
        if type(count) is not int or count < 1:
            raise RuntimeError("The compressed file contains no Gaussians.")
    return result
