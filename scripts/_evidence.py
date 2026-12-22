"""Hashing and memory helpers shared by the benchmark and release-gate scripts."""

from __future__ import annotations

import hashlib
import sys
from pathlib import Path


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def tree_sha256(root: Path) -> str:
    """Hash each file's relative POSIX path and content digest, in path order."""
    digest = hashlib.sha256()
    for path in sorted(item for item in root.rglob("*") if item.is_file()):
        digest.update(path.relative_to(root).as_posix().encode("utf-8"))
        digest.update(bytes.fromhex(sha256(path)))
    return digest.hexdigest()


def maximum_rss_bytes() -> int:
    """Lifetime peak resident memory of this process; 0 where it cannot be read."""
    # ru_maxrss is Unix-only, so `resource` is imported here, not at module top (#878).
    if sys.platform == "win32":
        return 0
    import resource

    value = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    # macOS reports bytes; Linux reports kilobytes.
    return value if sys.platform == "darwin" else value * 1024
