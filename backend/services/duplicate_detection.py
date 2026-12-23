from __future__ import annotations

import json
import os
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.orm import Session as DBSession

from ..db.models import Image
from ..db.models import Session as SessionModel

# ponytail: tunable heuristic, not a cryptographic guarantee. Raise if real
# flights legitimately share >70% of filenames (e.g. camera resets its counter
# each battery); lower if near-miss duplicates keep sneaking through.
FILENAME_OVERLAP_THRESHOLD = 0.7


def _normalize_folder(folder_path: str) -> str:
    return os.path.normcase(os.path.normpath(str(Path(folder_path))))


def _shared_name_counts(db: DBSession, names: set[str]) -> dict[int, int]:
    """Count, per session, the distinct incoming names it already has, in one query.

    The names travel as a single JSON parameter because an import can have more
    files than SQLite allows bound parameters. SQLite cuts a JSON string short at
    NUL, so such a name (never a real filename) is left out.
    """
    if not names:
        return {}
    incoming = func.json_each(json.dumps([n for n in names if "\0" not in n])).table_valued("value")
    return dict(
        db.query(Image.session_id, func.count(Image.filename.distinct()))
        .filter(Image.filename.in_(select(incoming.c.value)))
        .group_by(Image.session_id)
        .all()
    )


def find_duplicate_matches(
    db: DBSession,
    folder_path: str | None,
    filenames: list[str] | None,
) -> list[dict]:
    """Return existing sessions that likely duplicate the given import candidate.

    Cheap lazy fingerprint only: normalized folder_path equality, and/or
    filename-overlap ratio against each session's known images. No file
    bytes are read.
    """
    matches: list[dict] = []
    incoming_names = set(filenames) if filenames else set()
    normalized_candidate = _normalize_folder(folder_path) if folder_path else None

    shared_counts = _shared_name_counts(db, incoming_names)
    sessions = db.query(SessionModel.id, SessionModel.name, SessionModel.folder_path).order_by(
        SessionModel.id
    )

    for s in sessions:
        if normalized_candidate and s.folder_path:
            if _normalize_folder(s.folder_path) == normalized_candidate:
                matches.append({
                    "session_id": s.id,
                    "name": s.name,
                    "reason": "same folder path",
                    "overlap": 1.0,
                })
                continue

        if not incoming_names:
            continue
        overlap = shared_counts.get(s.id, 0) / len(incoming_names)
        if overlap >= FILENAME_OVERLAP_THRESHOLD:
            matches.append({
                "session_id": s.id,
                "name": s.name,
                "reason": f"{overlap:.0%} filename overlap",
                "overlap": round(overlap, 2),
            })

    return matches
