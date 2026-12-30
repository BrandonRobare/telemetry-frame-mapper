"""Tesla Dashcam sessions: choose local recordings, create a session, inspect it.

The selection routes take file locations, so only this machine may use them, and no
response ever repeats one.
"""

from __future__ import annotations

import datetime
import ipaddress
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_deployment_config
from ..db.database import get_db
from ..db.models import Project, TeslaCapture, TeslaDrive, TeslaScene
from ..db.models import Session as SessionModel
from ..services.tesla import inventory, measure, picture, route, scene_job, store, sync, traffic
from .sessions import DeleteOut, SessionOut

router = APIRouter(tags=["tesla"])

MeasurementState = Literal[
    "not_measured",
    "pending",
    "running",
    "complete",
    "failed",
    "cancelled",
    "interrupted",
    "measure_again",
]

_LOOPBACK_NAMES = ("localhost", "127.0.0.1", "::1")
_NO_SCENE = "This session has no such finished scene."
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
        raise HTTPException(
            status_code=409,
            detail="This session is busy: it is being inspected, or a drive is being measured.",
        )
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


# ---- drives, their measured timing and the saved window ----


class TeslaDriveOut(BaseModel):
    digest: str
    folder: str
    event: str
    start_time: str  # as the car's file names have it, local time with no zone
    minutes: int  # minute groups of files
    measurement_state: MeasurementState
    window_saved: bool
    scene_possible: bool  # from the saved window, on a computer that can build scenes


class TeslaDrivesOut(BaseModel):
    drives: list[TeslaDriveOut]


class TeslaEstimateOut(BaseModel):
    method: str
    offset_us: int | None
    spread_us: int | None
    residual_us: int | None
    used: bool
    reason: str


class TeslaCameraTimingOut(BaseModel):
    role: str
    clip_id: str
    offset_us: int | None
    method: str | None
    residual_us: int | None
    drift_us: int | None
    counter_difference: int | None
    dropped_frames: int | None
    telemetry: dict[str, int]  # frames by telemetry status
    position_present: bool
    reason: str | None  # why it is not lined up
    reason_message: str | None
    estimates: list[TeslaEstimateOut]


class TeslaMinuteOut(BaseModel):
    index: int
    start_us: int
    end_us: int
    placement: str  # first, counter (measured) or filename (to about a second)
    cameras: list[TeslaCameraTimingOut]


class TeslaReasonOut(BaseModel):
    code: str
    message: str


class TeslaHolesOut(BaseModel):
    role: str
    holes: list[tuple[int, int]] | None  # None: not known, the camera is not lined up


class TeslaEligibilityOut(BaseModel):
    solver: str
    eligible: bool
    reasons: list[TeslaReasonOut]


class TeslaWindowOut(BaseModel):
    start_us: int
    end_us: int
    status: str  # ready or blocked
    reasons: list[TeslaReasonOut]
    holes: list[TeslaHolesOut]
    eligibility: list[TeslaEligibilityOut]
    digest: str
    measurement_current: bool  # false: the window has to be saved again
    frames_stored: bool  # frame lists and pairing are kept, and not returned


class TeslaTimingOut(BaseModel):
    session_id: int
    digest: str
    state: MeasurementState
    error: str | None
    job_id: int | None
    measurement: str | None  # send it back when saving a window
    duration_us: int  # before the first measurement by file names and lengths, to about a second
    cameras: list[str]  # those with a usable file somewhere in the drive, front first
    max_window_us: int  # the longest window that can be saved
    max_scene_us: int  # the longest a scene can be built from
    total_minutes: int
    offset: int
    minutes: list[TeslaMinuteOut]
    window: TeslaWindowOut | None
    window_blocker: str | None  # why no computer can build a scene from the saved window
    scene_blocker: str | None  # the same, or why this computer cannot
    moving_cars_blocker: str | None  # why a scene that can be built would keep moving cars


class TeslaWindowRequest(BaseModel):
    start_us: int
    end_us: int
    measurement: str = Field(min_length=1, max_length=100)


class TeslaRouteSampleOut(BaseModel):
    """A value the car did not record is null."""

    t_us: int
    speed_mps: float | None
    heading_deg: float | None  # clockwise from north
    gear: Literal["park", "drive", "reverse", "neutral"] | None
    east_m: float | None  # from the first position in the window
    north_m: float | None


class TeslaRouteSegmentOut(BaseModel):
    start_us: int
    end_us: int
    samples: list[TeslaRouteSampleOut]


class TeslaRouteOut(BaseModel):
    state: Literal["ok", "no_window", "not_connected", "measure_again", "unreadable"]
    message: str | None
    start_us: int | None
    end_us: int | None
    has_position: bool
    cameras: list[str]  # those of the saved window, front first
    segments: list[TeslaRouteSegmentOut]
    gaps: list[tuple[int, int]]  # times without any observation


def _drives(capture: TeslaCapture) -> dict:
    try:
        return measure.drives(capture)
    except measure.Unreadable as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None


def _drive(db: DBSession, session_id: int, digest: str) -> sync.CaptureManifest:
    drive = _drives(_capture(db, session_id)).get(digest)
    if drive is None:
        raise HTTPException(status_code=404, detail="This session has no such drive.")
    return drive


@router.get("/sessions/{session_id}/tesla/drives", response_model=TeslaDrivesOut)
def get_tesla_drives(session_id: int, db: DBSession = Depends(get_db)):
    found = _drives(_capture(db, session_id))
    rows = {
        row.digest: row for row in db.query(TeslaDrive).filter(TeslaDrive.session_id == session_id)
    }
    out = []
    for digest, drive in found.items():
        row = rows.get(digest)
        first = min(drive.groups, key=lambda g: g.local_time)
        out.append(
            TeslaDriveOut(
                digest=digest,
                folder=first.folder,
                event=first.event,
                start_time=first.local_time,
                minutes=len(drive.groups),
                measurement_state=measure.state(db, row)[0],
                window_saved=row is not None and row.window_digest is not None,
                scene_possible=_blocker(scene_job.check_window, row) is None,
            )
        )
    return TeslaDrivesOut(drives=sorted(out, key=lambda d: (d.start_time, d.folder, d.event)))


@router.post(
    "/sessions/{session_id}/tesla/drives/{digest}/timing",
    status_code=202,
    response_model=InspectionStarted,
    dependencies=[Depends(_from_this_app)],
)
def measure_tesla_drive(session_id: int, digest: str, db: DBSession = Depends(get_db)):
    _drive(db, session_id, digest)
    job_id = measure.start(db, session_id, digest)
    if job_id is None:
        raise HTTPException(
            status_code=409,
            detail="This drive is already being measured, or the session is being inspected.",
        )
    return InspectionStarted(job_id=job_id)


def _blocker(check, row: TeslaDrive | None) -> str | None:
    try:
        check(row)
    except scene_job.Refused as exc:
        return str(exc)
    return None


@router.get("/sessions/{session_id}/tesla/drives/{digest}/timing", response_model=TeslaTimingOut)
def get_tesla_timing(
    session_id: int,
    digest: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    db: DBSession = Depends(get_db),
):
    drive = _drive(db, session_id, digest)
    row = db.get(TeslaDrive, (session_id, digest))
    stored = measure.read_measurement(row)
    state, error = measure.state(db, row, readable=stored is not None)
    clocks = stored["clocks"] if stored else []
    spans = stored["alignments"]["groups"] if stored else []  # [start, end, ...] per minute
    minutes = [
        {
            **clock,
            "end_us": span[1],
            "cameras": [
                {**c, "telemetry": dict(c["telemetry"]), "reason_message": sync.reason_text(c)}
                for c in clock["cameras"]
            ],
        }
        for clock, span in zip(
            clocks[offset : offset + limit], spans[offset : offset + limit], strict=True
        )
    ]
    scene_blocker = _blocker(scene_job.check, row)
    places = [] if stored else sync.file_places(drive)
    roles = {clip.role for group in drive.groups for clip in sync._usable(group)}
    return TeslaTimingOut(
        session_id=session_id,
        digest=drive.digest,
        state=state,
        error=error,
        job_id=row.job_id if row else None,
        measurement=row.measurement if stored else None,
        duration_us=max([g[1] for g in spans] + [p.end for p in places], default=0),
        cameras=[role for role in inventory.ROLES if role in roles],
        max_window_us=measure.MAX_SAVED_WINDOW_US,
        max_scene_us=scene_job.MAX_WINDOW_US,
        total_minutes=len(clocks),
        offset=offset,
        minutes=minutes,
        window=measure.read_window(row),
        window_blocker=_blocker(scene_job.check_window, row),
        scene_blocker=scene_blocker,
        moving_cars_blocker=None if scene_blocker else traffic.blocker(scene_job.detector_folder()),
    )


@router.patch(
    "/sessions/{session_id}/tesla/drives/{digest}/window",
    response_model=TeslaWindowOut,
    dependencies=[Depends(_from_this_app)],
)
def save_tesla_window(
    session_id: int, digest: str, body: TeslaWindowRequest, db: DBSession = Depends(get_db)
):
    drive = _drive(db, session_id, digest)
    try:
        row = measure.save_window(
            db, session_id, drive, body.start_us, body.end_us, body.measurement
        )
    except sync.WindowError as exc:
        raise HTTPException(status_code=422, detail=f"Choose another range: {exc}.") from None
    except (measure.Stale, measure.Unreadable) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return measure.read_window(row)


@router.get("/sessions/{session_id}/tesla/drives/{digest}/route", response_model=TeslaRouteOut)
def get_tesla_route(
    session_id: int, digest: str, response: Response, db: DBSession = Depends(get_db)
):
    """The saved window's route, read from the recordings now. Nothing of it is stored."""
    drive = _drive(db, session_id, digest)
    selection = store.Selection.from_json(db.get(TeslaCapture, session_id).selection_json)
    row = db.get(TeslaDrive, (session_id, digest))
    response.headers["Cache-Control"] = "no-store"
    try:
        return route.read(selection, drive, row)
    except (store.MediaError, inventory.CaptureError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None


@router.get(
    "/sessions/{session_id}/tesla/drives/{digest}/picture",
    response_class=Response,
    responses={200: {"content": {"image/jpeg": {}}}},
)
def get_tesla_picture(
    session_id: int,
    digest: str,
    role: Literal[inventory.ROLES],
    t_us: int,
    clock: Literal["window", "drive"] = "window",
    db: DBSession = Depends(get_db),
):
    """One camera's frame at one time, decoded now and kept nowhere.

    ``clock`` says which times are allowed: those of the saved window, only for cameras that are
    lined up, or any of the drive, where a camera that is not lined up counts from the start of
    its own file.
    """
    drive = _drive(db, session_id, digest)
    selection = store.Selection.from_json(db.get(TeslaCapture, session_id).selection_json)
    row = db.get(TeslaDrive, (session_id, digest))
    try:
        read = picture.read_drive if clock == "drive" else picture.read
        found = read(selection, drive, row, role, t_us)
    except picture.Outside as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except picture.NoPicture as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from None
    except picture.Busy as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from None
    except (picture.Refused, measure.Unreadable, store.MediaError, inventory.CaptureError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    headers = {"Cache-Control": "private, no-store"}
    return Response(found, media_type="image/jpeg", headers=headers)


# ---- scenes ----


class TeslaSceneStarted(BaseModel):
    scene_id: int
    job_id: int


class TeslaSceneOut(BaseModel):
    id: int
    digest: str  # of the drive
    start_us: int
    end_us: int
    state: Literal["pending", "running", "complete", "failed", "cancelled", "interrupted"]
    error: str | None
    job_id: int
    step: str | None
    progress_pct: float
    pictures: int | None
    gaussian_count: int | None
    picture: str | None  # its address
    created_at: datetime.datetime


class TeslaScenesOut(BaseModel):
    scenes: list[TeslaSceneOut]


class TeslaPoseOut(BaseModel):
    t_us: int  # from the start of the drive
    position: tuple[float, float, float]
    forward: tuple[float, float, float]
    up: tuple[float, float, float]


class TeslaSceneOptions(BaseModel):
    take_out_moving_cars: bool = True  # does nothing without the car detector


class TeslaSceneViewOut(BaseModel):
    background: tuple[float, float, float] | None  # the sky's colour, 0 to 1
    pictures_without_moving_cars: int | None  # None if nobody looked for them
    cameras: list[TeslaPoseOut]  # the front camera along the window


@router.post(
    "/sessions/{session_id}/tesla/drives/{digest}/scene",
    status_code=202,
    response_model=TeslaSceneStarted,
    dependencies=[Depends(_from_this_app)],
)
def build_tesla_scene(
    session_id: int,
    digest: str,
    options: TeslaSceneOptions | None = None,
    db: DBSession = Depends(get_db),
):
    """Build a 3D scene from the drive's saved window. Cancel it like any other job."""
    _drive(db, session_id, digest)
    try:
        chosen = (options or TeslaSceneOptions()).model_dump()
        scene_id, job_id = scene_job.start(db, session_id, digest, **chosen)
    except scene_job.Refused as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return TeslaSceneStarted(scene_id=scene_id, job_id=job_id)


@router.get("/sessions/{session_id}/tesla/scenes", response_model=TeslaScenesOut)
def get_tesla_scenes(session_id: int, db: DBSession = Depends(get_db)):
    """Every attempt, the newest first."""
    _capture(db, session_id)
    rows = db.query(TeslaScene).filter(TeslaScene.session_id == session_id)
    out = []
    for row in rows.order_by(TeslaScene.id.desc()):
        state, error = scene_job.state(db, row)
        out.append(
            TeslaSceneOut(
                id=row.id,
                digest=row.digest,
                start_us=row.window_start_us,
                end_us=row.window_end_us,
                state=state,
                error=error,
                job_id=row.job_id,
                step=row.step,
                progress_pct=row.progress_pct,
                pictures=row.pictures,
                gaussian_count=row.gaussian_count,
                picture=scene_job.picture(row),
                created_at=row.created_at,
            )
        )
    return TeslaScenesOut(scenes=out)


def _finished_scene(session_id: int, scene_id: int, db: DBSession = Depends(get_db)) -> Path:
    _capture(db, session_id)
    folder = scene_job.finished(db, session_id, scene_id)
    if folder is None:
        raise HTTPException(status_code=404, detail=_NO_SCENE)
    return folder


@router.delete(
    "/sessions/{session_id}/tesla/scenes/{scene_id}",
    response_model=DeleteOut,
    dependencies=[Depends(_from_this_app)],
)
def delete_tesla_scene(session_id: int, scene_id: int, db: DBSession = Depends(get_db)):
    """Delete one finished scene and its files. The recordings are not touched."""
    _capture(db, session_id)
    try:
        deleted = scene_job.delete(db, session_id, scene_id)
    except scene_job.Refused as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    if not deleted:
        raise HTTPException(status_code=404, detail=_NO_SCENE)
    return {"ok": True}


@router.get("/sessions/{session_id}/tesla/scenes/{scene_id}/view", response_model=TeslaSceneViewOut)
def get_tesla_scene_view(response: Response, folder: Path = Depends(_finished_scene)):
    """The front camera's path through a finished scene, in the scene's own axes."""
    response.headers["Cache-Control"] = "private, no-store"
    return scene_job.view(folder)


@router.get("/sessions/{session_id}/tesla/scenes/{scene_id}/splat", response_class=FileResponse)
def get_tesla_scene_splat(folder: Path = Depends(_finished_scene)):
    headers = {"Cache-Control": "private, no-store"}
    return FileResponse(
        folder / "scene.ply", media_type="application/octet-stream", headers=headers
    )


@router.get("/sessions/{session_id}/tesla/scenes/{scene_id}/picture", response_class=FileResponse)
def get_tesla_scene_picture(folder: Path = Depends(_finished_scene)):
    """The scene as the front camera would see it, in the middle of the drive."""
    picture = folder / "scene.jpg"
    if not picture.is_file():  # it could not be drawn, or an earlier version built the scene
        raise HTTPException(status_code=404, detail="This scene has no picture.")
    headers = {"Cache-Control": "private, no-store"}
    return FileResponse(picture, media_type="image/jpeg", headers=headers)
