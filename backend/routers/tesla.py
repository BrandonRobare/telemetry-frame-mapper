"""Tesla Dashcam sessions: choose local recordings, create a session, inspect it.

The selection routes take file locations, so only this machine may use them, and no
response ever repeats one.
"""

from __future__ import annotations

import datetime
import ipaddress
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_deployment_config
from ..db.database import get_db
from ..db.models import Project, TeslaCapture
from ..db.models import Session as SessionModel
from ..services.tesla import store
from .sessions import SessionOut

router = APIRouter(tags=["tesla"])

_LOOPBACK_NAMES = ("localhost", "127.0.0.1", "::1")
_NOT_A_CAPTURE = "This session has no recordings chosen. Delete it and create it again."


def _from_this_app(request: Request) -> None:
    """Refuse a web page from elsewhere. Browsers always name theirs in Origin on a POST."""
    origin = request.headers.get("origin")
    if origin is None or origin in get_deployment_config()["cors_origins"]:
        return
    if urlsplit(origin).netloc != request.headers.get("host"):
        raise HTTPException(status_code=403, detail="Requests from other sites are not allowed.")


def _from_this_machine(request: Request) -> None:
    """Refuse when in doubt: a proxied request can reach the app from a loopback address."""
    try:
        local = ipaddress.ip_address(request.client.host).is_loopback
    except (AttributeError, ValueError):
        local = False
    proxied = any(
        name in ("forwarded", "via", "x-real-ip") or name.startswith("x-forwarded-")
        for name in request.headers
    )
    if not local or proxied or request.url.hostname not in _LOOPBACK_NAMES:
        raise HTTPException(
            status_code=403,
            detail=(
                "Recordings can only be chosen on the computer that runs the app, opened as "
                "localhost."
            ),
        )


class SelectionRequest(BaseModel):
    folder: str | None = Field(default=None, max_length=4096)
    files: list[str] | None = Field(default=None, max_length=store.MAX_SELECTED_FILES)


class SelectionOut(BaseModel):
    selection_id: str
    expires_in_s: int


class TeslaSessionRequest(BaseModel):
    selection_id: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=200)
    project_id: int | None = Field(default=None, gt=0)


class InspectionStarted(BaseModel):
    job_id: int


class TeslaClipOut(BaseModel):
    clip_id: str
    name: str
    role: str
    state: str
    message: str
    size_bytes: int | None


class TeslaGroupOut(BaseModel):
    folder: str
    event: str
    timestamp_text: str
    local_time: str
    partial: bool
    missing_roles: list[str]
    clips: list[TeslaClipOut]


class TeslaQuarantinedOut(BaseModel):
    clip_id: str
    name: str
    reason: str
    message: str


class TeslaCaptureOut(BaseModel):
    session_id: int
    media_available: bool
    inspection_state: Literal[
        "not_inspected", "pending", "running", "complete", "failed", "cancelled", "interrupted"
    ]
    inspection_job_id: int | None
    inspection_error: str | None
    # "inspect_again": a manifest is stored, but this version cannot read it.
    manifest_state: Literal["none", "ready", "inspect_again"]
    schema_version: int | None
    digest: str | None
    encrypted_folder: bool
    total_groups: int
    # Over every group, not only the page asked for.
    complete_groups: int  # every expected camera is there and usable
    incomplete_groups: int  # at least one expected camera has no file
    offset: int
    groups: list[TeslaGroupOut]
    quarantine: list[TeslaQuarantinedOut]
    frame_tables_stored: bool  # per-frame timestamps are kept, and not returned here


@router.post(
    "/tesla/selections",
    response_model=SelectionOut,
    dependencies=[Depends(_from_this_app), Depends(_from_this_machine)],
)
def create_selection(body: SelectionRequest):
    try:
        selection = store.choose(body.folder, body.files)
    except store.MediaError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except (OSError, ValueError):  # for example a name the file system cannot hold
        raise HTTPException(status_code=422, detail=store.NOT_ALLOWED) from None
    return SelectionOut(
        selection_id=store.remember_selection(selection), expires_in_s=store.SELECTION_TTL_S
    )


@router.post("/sessions/tesla", response_model=SessionOut, dependencies=[Depends(_from_this_app)])
def create_tesla_session(body: TeslaSessionRequest, db: DBSession = Depends(get_db)):
    # Checked first, so that a wrong project does not use up the selection.
    if body.project_id is not None and db.get(Project, body.project_id) is None:
        raise HTTPException(status_code=404, detail="Project not found")
    selection = store.take_selection(body.selection_id)
    if selection is None:
        raise HTTPException(
            status_code=404,
            detail="That selection is no longer valid. Choose the recordings again.",
        )
    session = SessionModel(
        name=body.name,
        source="tesla",
        project_id=body.project_id,
        imported_at=datetime.datetime.now(datetime.UTC),
        photo_count=0,
        usable_count=0,
        tesla_capture=TeslaCapture(selection_json=selection.to_json()),
    )
    db.add(session)
    try:
        db.commit()
    except SQLAlchemyError:
        # The driver's message quotes the values, which are file locations.
        db.rollback()
        raise HTTPException(status_code=503, detail="The session could not be saved.") from None
    db.refresh(session)
    return session


def _capture(db: DBSession, session_id: int) -> TeslaCapture:
    session = db.get(SessionModel, session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")
    if session.source != "tesla":
        raise HTTPException(status_code=409, detail="This is not a Tesla Dashcam session.")
    capture = db.get(TeslaCapture, session_id)
    if capture is None:  # for example restored from a backup that left this machine
        raise HTTPException(status_code=409, detail=_NOT_A_CAPTURE)
    return capture


@router.post(
    "/sessions/{session_id}/tesla/inspect",
    status_code=202,
    response_model=InspectionStarted,
    dependencies=[Depends(_from_this_app)],
)
def inspect_tesla_session(session_id: int, db: DBSession = Depends(get_db)):
    _capture(db, session_id)
    job_id = store.start_inspection(db, session_id)
    if job_id is None:
        raise HTTPException(status_code=409, detail="This session is already being inspected.")
    return InspectionStarted(job_id=job_id)


@router.get("/sessions/{session_id}/tesla/capture", response_model=TeslaCaptureOut)
def get_tesla_capture(
    session_id: int,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    db: DBSession = Depends(get_db),
):
    capture = _capture(db, session_id)
    state, error = store.inspection_state(db, capture)
    manifest = store.read_manifest(capture)
    stored = "none" if capture.manifest is None else "inspect_again"
    found = manifest or {"groups": [], "quarantine": [], "encrypted_folder": False}
    return TeslaCaptureOut(
        session_id=session_id,
        media_available=store.media_available(store.Selection.from_json(capture.selection_json)),
        inspection_state=state,
        inspection_job_id=capture.job_id,
        inspection_error=error,
        manifest_state="ready" if manifest else stored,
        schema_version=capture.schema_version,
        digest=capture.digest if manifest else None,
        encrypted_folder=found["encrypted_folder"],
        total_groups=len(found["groups"]),
        complete_groups=sum(
            not g["missing_roles"] and all(c["state"] == "usable" for c in g["clips"])
            for g in found["groups"]
        ),
        incomplete_groups=sum(bool(g["missing_roles"]) for g in found["groups"]),
        offset=offset,
        # The response models name what leaves: no frame tables, hashes or stream details.
        groups=found["groups"][offset : offset + limit],
        quarantine=found["quarantine"],
        frame_tables_stored=manifest is not None,
    )
