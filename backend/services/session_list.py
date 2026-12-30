"""What a list of sessions says about each one: what it has come to, and its picture."""

from __future__ import annotations

import datetime
from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Literal

from sqlalchemy import func
from sqlalchemy.orm import Session as DBSession

from backend.db.models import Image, JobQueueEntry, Reconstruction, TeslaScene
from backend.db.models import Session as SessionModel
from backend.services.ingest_orchestrator import get_progress
from backend.services.reconstruction.paths import scene_picture
from backend.services.tesla import scene_job

SessionState = Literal[
    "importing", "no_photos", "no_usable_photos", "no_run", "running", "failed", "positions_only",
    "ready",
]


@dataclass(frozen=True)
class Run:
    """A run of a drone session, or an attempt to build a drive's scene."""

    status: str
    step: str | None = None
    picture: str | None = None

    @property
    def has_scene(self) -> bool:
        return self.status == "complete" and self.step != "colmap_only"


@dataclass(frozen=True)
class Details:
    state: SessionState
    picture: str | None  # the address of its newest scene's picture, else of its first usable photo
    taken_at: datetime.datetime | None  # when that photo was taken; without a zone if unknown


def session_state(
    source: str, photos: int, usable: int, runs: Iterable[Run], importing: bool = False
) -> SessionState:
    """``runs`` start with the newest. The newest that still counts decides, but one that only
    placed the photos does not hide an earlier scene.

    The browser follows the same rule for the open session (``sessionCondition`` in stages.ts).
    tests/session_states.json holds the cases for both.
    """
    counted = [run for run in runs if run.status not in ("cancelled", "archived")]
    if not counted:
        if source == "drone" and not photos:
            return "importing" if importing else "no_photos"
        if source == "drone" and not usable:
            return "no_usable_photos"
        return "no_run"
    if counted[0].status == "complete":
        return "ready" if any(run.has_scene for run in counted) else "positions_only"
    return "failed" if counted[0].status in ("failed", "interrupted") else "running"


def _runs(db: DBSession, ids: list[int]) -> dict[int, list[Run]]:
    """Every session's runs, the newest first."""
    runs = defaultdict(list)
    rec = Reconstruction
    rows = (
        db.query(rec.id, rec.session_id, rec.status, rec.step, rec.thumb_path)
        .filter(rec.session_id.in_(ids))
        .order_by(rec.id.desc())
    )
    for number, session_id, status, step, thumb_path in rows:
        runs[session_id].append(Run(status, step, scene_picture(number, thumb_path)))
    attempts = (
        db.query(TeslaScene, JobQueueEntry)
        .outerjoin(JobQueueEntry, JobQueueEntry.id == TeslaScene.job_id)
        .filter(TeslaScene.session_id.in_(ids))
        .order_by(TeslaScene.id.desc())
    )
    for scene, job in attempts:
        state, _error = scene_job.state_of(scene, job)
        runs[scene.session_id].append(Run(state, picture=scene_job.picture(scene)))
    return runs


def _first_photos(db: DBSession, ids: list[int]) -> dict[int, tuple[int, datetime.datetime | None]]:
    """Every session's photo that was taken first, a usable one if it has any: (its ID, when)."""
    order = Image.usable.desc(), Image.timestamp.is_(None), Image.timestamp, Image.id
    place = func.row_number().over(partition_by=Image.session_id, order_by=order)
    photos = (
        db.query(
            Image.session_id, Image.id, Image.timestamp, Image.timestamp_has_zone,
            place.label("place"),
        )
        .filter(Image.session_id.in_(ids))
        .subquery()
    )
    return {
        # Local time goes out without an offset, so that nobody converts it as if it were UTC.
        row.session_id: (
            row.id,
            row.timestamp.replace(tzinfo=None)
            if row.timestamp and row.timestamp_has_zone is False
            else row.timestamp,
        )
        for row in db.query(photos).filter(photos.c.place == 1)
    }


def details(db: DBSession, sessions: Sequence[SessionModel]) -> dict[int, Details]:
    """By session ID. The number of queries does not depend on how many sessions there are."""
    ids = [session.id for session in sessions]
    runs, photos = _runs(db, ids), _first_photos(db, ids)
    found = {}
    for session in sessions:
        photo, taken_at = photos.get(session.id, (None, None))
        scene = next((run for run in runs[session.id] if run.has_scene), None)
        found[session.id] = Details(
            session_state(
                session.source, session.photo_count, session.usable_count, runs[session.id],
                importing=get_progress(session.id)["status"] in ("pending", "running"),
            ),
            (scene and scene.picture) or (photo and f"/images/{photo}/thumb") or None,
            taken_at,
        )
    return found
