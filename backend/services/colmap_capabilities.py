"""COLMAP version and capability detection.

Cached probe that runs once at import time (also callable on demand via
`probe_colmap()`) and surfaces the version string, banner, and whether
specific 4.x features are available: spatial_matcher, global_mapper,
pose_prior_mapper, and Caspar GPU bundle-adjustment backend.

The module-level dict `_CAPABILITIES` is populated lazily — import is
safe even when COLMAP is not installed (everything reads as False/None).
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import socket
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

import psutil
from PIL import Image

logger = logging.getLogger(__name__)

# Parsed version tuple: (major, minor, patch_string)
_VERSION_RE = re.compile(
    r"COLMAP\s+(?:(\d+)\.(\d+)(?:\.([\w.]+))?)"
    r"|(?:version\s+)?(\d+)\.(\d+)(?:\.([\w.]+))?",
    re.IGNORECASE,
)

_CAPABILITIES: dict[str, object] | None = None

_DISPLAY_TIMEOUT_S = 5.0
_SIFT_MAX_SIDE = 3200  # COLMAP shrinks larger photos to this before SIFT
# Measured per thread on 3200x2400 pixels: 2.2 GB with 3.9.1 and 2.4 GB with 4.2.1.
_SIFT_BYTES_PER_PIXEL = 340


def _run_colmap_help(*args: str) -> tuple[str, str] | None:
    """Return (stdout, stderr) from ``colmap <args>``, or None on failure."""
    exe = shutil.which("colmap")
    if not exe:
        return None
    try:
        result = subprocess.run(
            [exe, *args],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        return result.stdout, result.stderr
    except Exception:
        logger.warning("Could not run colmap %s", " ".join(args), exc_info=True)
        return None


def _parse_version_colmap_text(stdout: str, stderr: str) -> tuple[int, int, str] | None:
    """Extract ``(major, minor, patch_str)`` from COLMAP version / help output."""
    combined = f"{stdout}\n{stderr}"

    # COLMAP 4.x: `colmap -h` prints "COLMAP 4.1.0dev0 ..."
    m = _VERSION_RE.search(combined)
    if m:
        groups = m.groups()
        major = int(groups[0] or groups[3])
        minor = int(groups[1] or groups[4])
        patch = (groups[2] or groups[5]) or "0"
        return major, minor, patch

    # `colmap version` separate invocation
    result = _run_colmap_help("version")
    if result:
        out, err = result
        m = _VERSION_RE.search(f"{out}\n{err}")
        if m:
            groups = m.groups()
            major = int(groups[0] or groups[3])
            minor = int(groups[1] or groups[4])
            patch = (groups[2] or groups[5]) or "0"
            return major, minor, patch

    return None


def _check_subcommand(subcommand: str) -> bool:
    """Check whether ``colmap <subcommand>`` is a known subcommand."""
    result = _run_colmap_help("-h")
    if not result:
        return False
    return any(
        line.strip().startswith(subcommand)
        for line in (result[0] + result[1]).splitlines()
    )


@lru_cache(maxsize=1)
def probe_colmap() -> dict[str, object]:
    """Probe the installed COLMAP binary for version and feature flags.

    Returns a dictionary keyed by:
        available: bool  — COLMAP binary found on PATH
        version: str | None  — raw version string / banner line
        major: int | None
        minor: int | None
        patch: str | None
        is_v4: bool  — major >= 4
        features:
            spatial_matcher: bool
            global_mapper: bool
            pose_prior_mapper: bool
            caspar: bool
    """
    exe = shutil.which("colmap")
    if not exe:
        return {
            "available": False,
            "version": None,
            "major": None,
            "minor": None,
            "patch": None,
            "is_v4": False,
            "features": {
                "spatial_matcher": False,
                "global_mapper": False,
                "pose_prior_mapper": False,
                "caspar": False,
            },
        }

    # Version
    result = _run_colmap_help("-h")
    vtuple = None
    banner = None
    if result:
        out, err = result
        vtuple = _parse_version_colmap_text(out, err)
        for line in (out + err).splitlines():
            stripped = line.strip()
            if stripped and ("COLMAP" in stripped or "colmap" in stripped.lower()):
                banner = stripped[:200]
                break

    major, minor, patch = vtuple if vtuple else (None, None, None)
    is_v4 = major is not None and major >= 4

    # Feature detection
    features: dict[str, bool] = {
        "spatial_matcher": False,
        "global_mapper": False,
        "pose_prior_mapper": False,
        "caspar": False,
    }

    if exe:
        # spatial_matcher, global_mapper, pose_prior_mapper: look in subcommand help
        for subcmd, key in [
            ("spatial_matcher", "spatial_matcher"),
            ("global_mapper", "global_mapper"),
            ("pose_prior_mapper", "pose_prior_mapper"),
        ]:
            features[key] = _check_subcommand(subcmd)

        # Caspar: check bundle_adjuster --help for "BundleAdjustmentCaspar"
        ba_result = _run_colmap_help("bundle_adjuster", "--help")
        if ba_result:
            ba_text = ba_result[0] + ba_result[1]
            features["caspar"] = "BundleAdjustmentCaspar" in ba_text

    return {
        "available": True,
        "version": banner,
        "major": major,
        "minor": minor,
        "patch": patch,
        "is_v4": is_v4,
        "features": features,
    }


def get_capabilities() -> dict[str, object]:
    """Return the COLMAP capability probe, cached once COLMAP has been found."""
    global _CAPABILITIES
    # It can be installed while the app runs, and Start is then enabled without a restart.
    if _CAPABILITIES is None or not _CAPABILITIES["available"]:
        probe_colmap.cache_clear()
        _CAPABILITIES = probe_colmap()
    return _CAPABILITIES


def _option(subcommand: str, name: str) -> str | None:
    """The full name of an option, read from the binary's help: newer versions renamed some."""
    found = re.search(rf"--\w+\.{name}\b", "\n".join(_run_colmap_help(subcommand, "-h") or ()))
    return found.group() if found else None


def _display_answers(name: str) -> bool:
    """Whether an X server replies at *name* (a DISPLAY value such as ``:0``).

    Being able to connect is not enough: WSL can accept the connection with nothing usable
    behind it.
    """
    host, _, number = name.rpartition(":")
    number = number.split(".")[0]
    try:
        if host in ("", "unix"):
            connection = socket.socket(socket.AF_UNIX)
            address: str | tuple[str, int] = f"/tmp/.X11-unix/X{number}"
        else:
            connection = socket.socket(socket.AF_INET)
            address = (host, 6000 + int(number))
        with connection:
            connection.settimeout(_DISPLAY_TIMEOUT_S)
            connection.connect(address)
            # X11 setup request: little-endian, protocol 11.0, no credentials. A refusal is
            # a reply too, and COLMAP has the user's credentials.
            connection.sendall(b"l\0\x0b\0" + bytes(8))
            return bool(connection.recv(1))
    except (OSError, OverflowError, ValueError):
        return False


def cpu_options(subcommand: str) -> list[str]:
    """Options that make ``colmap <subcommand>`` use the CPU, or [] to keep its default.

    COLMAP defaults to GPU SIFT. A build without CUDA falls back to OpenGL, which aborts
    when there is no working display, as in the Docker image or a remote WSL shell.
    """
    if sys.platform != "linux":
        return []
    banner = "\n".join(_run_colmap_help("-h") or ())
    if not re.search(r"without (CUDA|GPU)", banner):
        return []
    display = os.environ.get("DISPLAY")
    if _display_answers(display) if display else os.environ.get("WAYLAND_DISPLAY"):
        return []
    option = _option(subcommand, "use_gpu")
    return [option, "0"] if option else []


def extraction_thread_options(images_dir: Path, configured: int) -> list[str]:
    """Limit feature extraction to the threads that fit in free memory, at most *configured*.

    COLMAP uses every core by default, and each thread holds one photo's whole SIFT pyramid.
    """
    photo = next((path for path in sorted(images_dir.glob("*")) if path.is_file()), None)
    option = _option("feature_extractor", "num_threads") if photo else None
    if option is None:
        return []
    with Image.open(photo) as image:
        width, height = image.size
    scale = min(1.0, _SIFT_MAX_SIDE / max(width, height))
    per_thread = width * height * scale**2 * _SIFT_BYTES_PER_PIXEL
    fits = int(psutil.virtual_memory().available / per_thread)
    return [option, str(max(1, min(configured, fits)))]


def clear_capabilities_cache() -> None:
    """Invalidate cached capabilities so the next read re-probes."""
    global _CAPABILITIES
    _CAPABILITIES = None
    probe_colmap.cache_clear()
