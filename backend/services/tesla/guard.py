"""Keep Tesla sessions inspect-only.

``refuse_tesla_requests`` runs before every route. It looks for anything in the request
that is a session or belongs to one, and refuses a Tesla session unless the route is in
``ALLOWED``, so a new route is refused without anyone having to remember it.
"""

from __future__ import annotations

from collections.abc import Iterator

from fastapi import Depends, HTTPException, Request
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import String, cast, or_, select
from sqlalchemy.orm import Session as DBSession
from starlette.concurrency import run_in_threadpool

from backend.db.database import get_db
from backend.db.models import (
    CoverageRun,
    Image,
    MissionPlan,
    Reconstruction,
    SessionComparison,
    ShareLink,
)
from backend.db.models import Session as SessionModel
from backend.services.share_links import token_hash

REFUSAL = "Tesla Dashcam sessions can only be inspected, organised and deleted."

# Reading, naming, organising, deleting and inspecting. Bulk archive refuses on its own.
ALLOWED = frozenset(
    {
        ("GET", "/sessions/{session_id}"),
        ("PATCH", "/sessions/{session_id}"),
        ("DELETE", "/sessions/{session_id}"),
        ("GET", "/sessions/{session_id}/progress"),
        ("POST", "/sessions/bulk"),
        ("GET", "/session-log"),
        ("GET", "/jobs/"),  # a flight's runs, so none for a drive
        ("POST", "/sessions/{session_id}/tesla/inspect"),
        ("GET", "/sessions/{session_id}/tesla/capture"),
        ("GET", "/sessions/{session_id}/tesla/drives"),
        ("POST", "/sessions/{session_id}/tesla/drives/{digest}/timing"),
        ("GET", "/sessions/{session_id}/tesla/drives/{digest}/timing"),
        ("PATCH", "/sessions/{session_id}/tesla/drives/{digest}/window"),
        ("GET", "/sessions/{session_id}/tesla/drives/{digest}/route"),
        ("GET", "/sessions/{session_id}/tesla/drives/{digest}/picture"),
        ("POST", "/sessions/{session_id}/tesla/drives/{digest}/scene"),
        ("GET", "/sessions/{session_id}/tesla/scenes"),
        ("DELETE", "/sessions/{session_id}/tesla/scenes/{scene_id}"),
        ("GET", "/sessions/{session_id}/tesla/scenes/{scene_id}/view"),
        ("GET", "/sessions/{session_id}/tesla/scenes/{scene_id}/splat"),
        ("GET", "/sessions/{session_id}/tesla/scenes/{scene_id}/picture"),
    }
)

# Request field names, wherever they appear: path, query, form or JSON body.
_SESSION = ("session_id", "session_ids", "session_a_id", "session_b_id")
_RECONSTRUCTION = (
    "reconstruction_id",
    "reconstruction_a_id",
    "reconstruction_b_id",
    "parent_reconstruction_id",
)


# The same reading of an ID as a route's own `int` field, so no spelling gets past.
_ID = TypeAdapter(int)


def refuse_tesla_session(session: SessionModel) -> None:
    if session.source == "tesla":
        raise HTTPException(status_code=409, detail=REFUSAL)


async def _fields(request: Request, has_body: bool) -> list[tuple[str, object]]:
    fields = [*request.path_params.items(), *request.query_params.multi_items()]
    kind = request.headers.get("content-type", "").lower()
    if not has_body:  # a route that declares no body ignores one, so none is read
        return fields
    if kind.startswith(("multipart/", "application/x-www-form-urlencoded")):
        fields += (await request.form()).multi_items()
    else:
        try:
            body = await request.json()
        except (ValueError, RecursionError):
            body = None
        if isinstance(body, dict):
            fields += body.items()
    return fields


def _numbers(fields: list, names: tuple[str, ...]) -> Iterator[int]:
    for name, value in fields:
        if name not in names:
            continue
        for item in value if isinstance(value, list) else [value]:
            try:
                number = _ID.validate_python(item)
            except ValidationError:
                continue
            if 0 < number < 2**63:
                yield number


def _reaches_tesla(db: DBSession, fields: list) -> bool:
    """Whether the request names a Tesla session, or something one owns. One statement."""
    id_ = SessionModel.id
    named: list = []

    def when(names: tuple[str, ...], condition) -> None:
        if ids := set(_numbers(fields, names)):
            named.append(condition(ids))

    def owned(column, key):
        return lambda ids: id_.in_(select(column).where(key.in_(ids)))

    def covered(runs):
        return cast(id_, String).in_(
            select(CoverageRun.session_ids).where(CoverageRun.id.in_(runs))
        )

    when(_SESSION, id_.in_)
    when(_RECONSTRUCTION, owned(Reconstruction.session_id, Reconstruction.id))
    when(("image_id", "image_ids"), owned(Image.session_id, Image.id))
    for column in (SessionComparison.session_a_id, SessionComparison.session_b_id):
        when(("comparison_id",), owned(column, SessionComparison.id))
    when(("run_id", "coverage_run_id"), covered)
    plans = select(MissionPlan.coverage_run_id)
    when(("plan_id",), lambda ids: covered(plans.where(MissionPlan.id.in_(ids))))
    for name, value in fields:
        if name == "token":
            links = select(Reconstruction.session_id).join(ShareLink)
            named.append(id_.in_(links.where(ShareLink.token_hash == token_hash(str(value)))))
    if not named:
        return False
    tesla = db.query(id_).filter(SessionModel.source == "tesla", or_(*named))
    return tesla.first() is not None


async def refuse_tesla_requests(request: Request, db: DBSession = Depends(get_db)) -> None:
    route = request.scope.get("route")
    if (request.method, getattr(route, "path", None)) in ALLOWED:
        return
    fields = await _fields(request, getattr(route, "body_field", None) is not None)
    # In a thread: a busy database must not stall every other request.
    if await run_in_threadpool(_reaches_tesla, db, fields):
        raise HTTPException(status_code=409, detail=REFUSAL)
