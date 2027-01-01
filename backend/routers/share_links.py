"""Public share viewer endpoints for persisted and legacy share links."""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_config
from ..core.paths import confine_path
from ..db.database import get_db
from ..db.models import Reconstruction, ShareLink, ShareLinkUnlockSession
from ..response_schemas import ShareViewerPayload
from ..services.pin_lock import record_unlock_failure, reset_unlock_attempts, unlock_retry_after
from ..services.reconstruction.paths import stored_thumbnail
from ..services.session_list import first_photos
from ..services.share_links import (
    SHARE_LINK_PREFIX,
    UNLOCK_COOKIE_NAME,
    build_public_viewer_payload,
    create_opaque_token,
    now_utc,
    parse_share_token,
    token_hash,
    verify_password,
)
from .images import stored_picture_response

router = APIRouter(prefix="/share", tags=["share"])

# Sent as ``code`` beside ``detail`` in the 401 for a locked link. The share viewer
# shows its password form on this code, so the message text can change freely.
SHARE_PASSWORD_REQUIRED_CODE = "share_password_required"

# The shared page shows these to whoever opened the link.
_UNKNOWN = (
    "This link is not known here, or it has ended. Check that the whole address was opened, "
    "or ask whoever sent it for a new one."
)
_GONE = "What this link showed is no longer here. Ask whoever sent it."


class ShareLinkUnlockRequest(BaseModel):
    password: str


class _SharePasswordRequired(Exception):
    """A password-protected link was opened without its unlock session."""


def _bare_token(token: str) -> str:
    return token.removeprefix(SHARE_LINK_PREFIX)


def _active_link(link: ShareLink) -> None:
    if link.revoked_at is not None:
        state = "was taken back"
    elif link.expires_at <= now_utc():
        state = "has ended"
    else:
        return
    raise HTTPException(
        status_code=410, detail=f"This link {state}. Ask whoever sent it for a new one."
    )


def _finished(rec: Reconstruction | None) -> Reconstruction:
    if not rec:
        raise HTTPException(status_code=404, detail=_GONE)
    if rec.status != "complete":
        raise HTTPException(status_code=410, detail=_GONE)
    return rec


def _reconstruction_for_link(link: ShareLink, db: DBSession) -> Reconstruction:
    _active_link(link)
    return _finished(
        db.query(Reconstruction).filter(Reconstruction.id == link.reconstruction_id).first()
    )


def _opened_links(
    request: Request, db: DBSession, *, include_expired: bool = False
) -> list[ShareLink]:
    """The links this browser has opened. Each has its own cookie, so that two can stay open."""
    hashes = [
        token_hash(value)
        for name, value in request.cookies.items()
        if name.startswith(UNLOCK_COOKIE_NAME)
    ]
    opened = (
        db.query(ShareLink)
        .join(ShareLink.unlock_sessions)
        .filter(ShareLinkUnlockSession.token_hash.in_(hashes))
    )
    if not include_expired:
        opened = opened.filter(ShareLinkUnlockSession.expires_at > now_utc())
    return opened.all()


def _cookie_secure(request: Request) -> bool:
    """Use Secure on HTTPS, including a TLS-terminating reverse proxy."""
    forwarded = request.headers.get("x-forwarded-proto", "").split(",", 1)[0].strip()
    return request.url.scheme == "https" or forwarded.lower() == "https"


def _set_unlock_cookie(
    response: Response, request: Request, link: ShareLink, db: DBSession
) -> None:
    if link in _opened_links(request, db):
        return
    raw_session = create_opaque_token()
    db.add(
        ShareLinkUnlockSession(
            share_link_id=link.id,
            token_hash=token_hash(raw_session),
            expires_at=link.expires_at,
        )
    )
    db.commit()
    response.set_cookie(
        f"{UNLOCK_COOKIE_NAME}_{link.id}",
        raw_session,
        max_age=max(1, int((link.expires_at - now_utc()).total_seconds())),
        path="/share",
        httponly=True,
        samesite="lax",
        secure=_cookie_secure(request),
    )


def _resolve_legacy_token(token: str, db: DBSession) -> Reconstruction:
    """Keep signed links behaving exactly as they did before persisted links."""
    try:
        parsed = parse_share_token(token)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=_UNKNOWN) from exc
    return _finished(
        db.query(Reconstruction).filter(Reconstruction.id == parsed.reconstruction_id).first()
    )


def _resolve_metadata_link(
    token: str, request: Request, response: Response, db: DBSession
) -> tuple[Reconstruction, ShareLink | None]:
    """Resolve a new link first; unrecognised values retain the legacy path, without a link."""
    raw_token = _bare_token(token)
    link = db.query(ShareLink).filter(ShareLink.token_hash == token_hash(raw_token)).first()
    if not link:
        return _resolve_legacy_token(raw_token, db), None
    rec = _reconstruction_for_link(link, db)
    if link.password_hash and link not in _opened_links(request, db):
        raise _SharePasswordRequired
    _set_unlock_cookie(response, request, link, db)
    return rec, link


def _resolve_artifact_link(
    reconstruction_id: int, token: str | None, request: Request, db: DBSession
) -> Reconstruction:
    """New links use the HttpOnly session; legacy links retain token query access."""
    if token:
        rec = _resolve_legacy_token(_bare_token(token), db)
    else:
        opened = _opened_links(request, db, include_expired=True)
        if not opened:
            raise HTTPException(status_code=401, detail="Share link unlock required")
        # Of two links to one run, the one that still works counts.
        link = max(
            opened,
            key=lambda one: (
                one.reconstruction_id == reconstruction_id, one.revoked_at is None, one.expires_at,
            ),
        )
        rec = _reconstruction_for_link(link, db)
    if rec.id != reconstruction_id:
        raise HTTPException(status_code=403, detail="Share link does not match reconstruction")
    return rec


def _safe_artifact_access(path_str: str) -> Path:
    """Validate that an artifact path is within configured safe directories."""
    cfg = get_config()
    for root in (cfg.exports_dir, cfg.processed_dir):
        try:
            return confine_path(Path(path_str), Path(root))
        except ValueError:
            continue
    raise HTTPException(status_code=403, detail="Artifact access denied")


def _artifact_available(path: str | None) -> bool:
    if not path:
        return False
    try:
        safe = _safe_artifact_access(path)
        return safe.is_file() and safe.stat().st_size > 0
    except (HTTPException, OSError, ValueError):
        return False


@router.post("/token/{token}/unlock", status_code=204)
def unlock_share_link(
    token: str,
    body: ShareLinkUnlockRequest,
    request: Request,
    response: Response,
    db: DBSession = Depends(get_db),
):
    """Verify a link password and issue a scoped HttpOnly unlock session."""
    attempts = request.app.state.share_unlock_attempts
    client = request.client.host if request.client else "unknown"
    retry_after = unlock_retry_after(attempts, client)
    if retry_after:
        raise HTTPException(
            status_code=429,
            detail="Too many wrong passwords. Wait a while, then try again.",
            headers={"Retry-After": str(retry_after)},
        )
    raw_token = _bare_token(token)
    link = db.query(ShareLink).filter(ShareLink.token_hash == token_hash(raw_token)).first()
    if not link:
        raise HTTPException(status_code=404, detail=_UNKNOWN)
    _reconstruction_for_link(link, db)
    if not link.password_hash:
        raise HTTPException(status_code=403, detail="Share link does not require a password")
    if not verify_password(body.password, link.password_hash):
        record_unlock_failure(attempts, client)
        raise HTTPException(status_code=403, detail="This is not the right password.")
    reset_unlock_attempts(attempts, client)
    _set_unlock_cookie(response, request, link, db)


@router.get("/token/{token}", responses={200: {"model": ShareViewerPayload}})
def public_viewer_metadata(
    token: str,
    request: Request,
    response: Response,
    db: DBSession = Depends(get_db),
):
    """Return read-only reconstruction metadata after required link access checks.

    A password-protected link without an unlock session is a 401 whose body carries
    ``code: "share_password_required"`` for the viewer to branch on.
    """
    try:
        rec, link = _resolve_metadata_link(token, request, response, db)
    except _SharePasswordRequired:
        return JSONResponse(
            status_code=401,
            content={
                "detail": "Share link password required",
                "code": SHARE_PASSWORD_REQUIRED_CODE,
            },
        )
    # The flight date comes with the title: a link shared without a name tells neither.
    title = link.title if link else None
    _photo, flown_at = first_photos(db, [rec.session_id]).get(rec.session_id, (None, None))
    return build_public_viewer_payload(
        rec,
        available=_artifact_available,
        title=title,
        flown_at=flown_at if title else None,
        legacy=link is None,
    )


@router.get("/{reconstruction_id}/picture", response_class=FileResponse)
def public_picture(
    reconstruction_id: int,
    request: Request,
    token: str | None = Query(None, description="Legacy signed share token"),
    db: DBSession = Depends(get_db),
):
    """The picture of a shared scene, for whoever may open its link."""
    rec = _resolve_artifact_link(reconstruction_id, token, request, db)
    stored = stored_thumbnail(rec.thumb_path)
    if stored is None:
        raise HTTPException(status_code=404, detail="Picture not found")
    picture = stored_picture_response(
        str(_safe_artifact_access(str(stored))), "Picture not found", "Not a JPEG or PNG"
    )
    # Asked for again each time, so that it is gone when the link is.
    picture.headers["Cache-Control"] = "private, no-cache"
    return picture


@router.get("/{reconstruction_id}/pointcloud")
def public_pointcloud(
    reconstruction_id: int,
    request: Request,
    token: str | None = Query(None, description="Legacy signed share token"),
    db: DBSession = Depends(get_db),
):
    """Download a point cloud using a new cookie session or legacy signed token."""
    rec = _resolve_artifact_link(reconstruction_id, token, request, db)
    if not rec.pointcloud_path:
        raise HTTPException(status_code=404, detail="Point cloud not available")
    safe_path = _safe_artifact_access(rec.pointcloud_path)
    if not safe_path.is_file():
        raise HTTPException(status_code=404, detail="Point cloud file not found on disk")
    return FileResponse(
        safe_path,
        media_type="application/vnd.las",
        filename=f"pointcloud_{rec.id}.las",
    )


@router.get("/{reconstruction_id}/splat")
def public_splat(
    reconstruction_id: int,
    request: Request,
    token: str | None = Query(None, description="Legacy signed share token"),
    lod: str = Query("full", pattern="^(full|medium|preview)$"),
    db: DBSession = Depends(get_db),
):
    """Download a splat using a new cookie session or legacy signed token."""
    rec = _resolve_artifact_link(reconstruction_id, token, request, db)
    path_map = {
        "full": rec.splat_path,
        "medium": rec.splat_medium_path,
        "preview": rec.splat_preview_path,
    }
    splat_path = path_map[lod]
    if not splat_path:
        raise HTTPException(status_code=404, detail=f"Splat ({lod}) not available")
    safe_path = _safe_artifact_access(splat_path)
    if not safe_path.is_file():
        raise HTTPException(status_code=404, detail=f"Splat file ({lod}) not found on disk")
    return FileResponse(
        safe_path,
        media_type="application/octet-stream",
        filename=f"splat_{rec.id}_{lod}.ply",
    )


@router.get("/{reconstruction_id}/mesh")
def public_mesh(
    reconstruction_id: int,
    request: Request,
    token: str | None = Query(None, description="Legacy signed share token"),
    format: str = Query("glb", pattern="^(glb|obj|mtl)$"),
    db: DBSession = Depends(get_db),
):
    """Download a mesh using a new cookie session or legacy signed token."""
    rec = _resolve_artifact_link(reconstruction_id, token, request, db)
    mesh_path = {
        "glb": rec.mesh_glb_path,
        "obj": rec.mesh_obj_path,
        "mtl": rec.mesh_mtl_path,
    }[format]
    if not mesh_path:
        raise HTTPException(status_code=404, detail=f"Mesh file ({format}) not available")
    safe_path = _safe_artifact_access(mesh_path)
    if not safe_path.is_file():
        raise HTTPException(status_code=404, detail=f"Mesh file ({format}) not found on disk")
    return FileResponse(
        safe_path,
        media_type={"glb": "model/gltf-binary", "obj": "text/plain", "mtl": "text/plain"}[format],
        filename=f"mesh_{rec.id}.{format}",
    )
