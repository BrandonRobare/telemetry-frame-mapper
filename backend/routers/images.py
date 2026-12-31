from __future__ import annotations

import datetime
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, RedirectResponse
from pydantic import BaseModel, field_serializer
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_config
from ..db.database import get_db
from ..db.models import Footprint, Image, Reconstruction, ReconstructionFrame
from ..services.ingest import THUMBNAIL_PX, renew_thumbnail
from ..services.ingest_orchestrator import update_usable_count

router = APIRouter(prefix="/images", tags=["images"])


# Every flag ingest assigns (quality.flag_image, UNSCORED_FLAG); the UI offers no others.
ImageFlag = Literal["good", "blurry", "dark", "bright", "no_gps", "unscored"]


class ImageOut(BaseModel):
    id: int
    session_id: int
    filename: str
    filepath: str
    thumb_path: str | None
    timestamp: datetime.datetime | None
    timestamp_has_zone: bool | None = None
    latitude: float | None
    longitude: float | None
    altitude_m: float | None
    # altitude_m is known to be above sea level, not above take-off.
    altitude_is_msl: bool = False
    original_latitude: float | None
    original_longitude: float | None
    original_altitude_m: float | None
    synced_latitude: float | None
    synced_longitude: float | None
    synced_altitude_m: float | None
    gps_source: str | None
    yaw: float | None
    gimbal_pitch: float | None
    width: int | None
    height: int | None
    focal_length_mm: float | None
    sharpness_score: float | None
    brightness_score: float | None
    colmap_error_px: float | None = None
    flag: str | None
    usable: bool | None
    notes: str | None

    model_config = {"from_attributes": True}

    @field_serializer("timestamp")
    def _omit_unknown_zone(self, value: datetime.datetime | None) -> datetime.datetime | None:
        """Send local time without an offset, so clients do not convert it as if it were UTC."""
        return value.replace(tzinfo=None) if value and self.timestamp_has_zone is False else value


class ImagePatch(BaseModel):
    flag: ImageFlag | None = None
    usable: bool | None = None


class ImageBulkPatch(BaseModel):
    image_ids: list[int]
    flag: ImageFlag | None = None
    usable: bool | None = None


@router.get("", response_model=list[ImageOut])
def list_images(
    session_id: int,
    flag: str | None = None,
    has_footprint: bool | None = None,
    db: DBSession = Depends(get_db),
):
    q = db.query(Image).filter(Image.session_id == session_id)
    if flag is not None:
        q = q.filter(Image.flag == flag)
    if has_footprint is True:
        # Must have a matching Footprint row
        q = q.join(Footprint, Footprint.image_id == Image.id)
    elif has_footprint is False:
        # Must NOT have a matching Footprint row
        q = q.outerjoin(Footprint, Footprint.image_id == Image.id).filter(
            Footprint.id.is_(None)
        )
    images = q.all()

    # Build reproj error map from most recent completed reconstruction
    reproj_map: dict[int, float] = {}
    latest = (
        db.query(Reconstruction.id)
        .filter(Reconstruction.session_id == session_id, Reconstruction.status == "complete")
        .order_by(Reconstruction.id.desc())
        .first()
    )
    if latest:
        frames = db.query(ReconstructionFrame).filter(
            ReconstructionFrame.reconstruction_id == latest.id
        ).all()
        reproj_map = {f.image_id: f.colmap_error_px for f in frames}

    return [
        ImageOut.model_validate(img).model_copy(update={"colmap_error_px": reproj_map.get(img.id)})
        for img in images
    ]


@router.patch("/bulk")
def bulk_patch_images(body: ImageBulkPatch, db: DBSession = Depends(get_db)) -> dict:
    """Apply a flag and/or usable change to many images in one request.

    Defined before ``/{image_id}`` so the literal ``bulk`` path is not parsed as
    an id. Returns the number of rows updated.
    """
    if not body.image_ids:
        return {"updated": 0}
    # Undo can restore an explicit null. Omitted fields must stay untouched.
    values = body.model_dump(exclude_unset=True, exclude={"image_ids"})
    if not values:
        raise HTTPException(status_code=400, detail="Provide flag and/or usable")
    updated = (
        db.query(Image)
        .filter(Image.id.in_(body.image_ids))
        .update(values, synchronize_session=False)
    )
    if "usable" in values:
        update_usable_count(
            db, db.query(Image.session_id).filter(Image.id.in_(body.image_ids)).distinct()
        )
    db.commit()
    return {"updated": updated}


@router.patch("/{image_id}", response_model=ImageOut)
def patch_image(image_id: int, body: ImagePatch, db: DBSession = Depends(get_db)):
    img = db.query(Image).filter(Image.id == image_id).first()
    if not img:
        raise HTTPException(status_code=404, detail="Image not found")
    if body.flag is not None:
        img.flag = body.flag
    if body.usable is not None:
        img.usable = body.usable
        db.flush()
        update_usable_count(db, [img.session_id])
    db.commit()
    db.refresh(img)
    return img


# What a file starts with, for the two formats every browser can show.
_ORIGINAL_TYPES = {b"\xff\xd8\xff": "image/jpeg", b"\x89PNG\r\n\x1a\n": "image/png"}


def stored_picture_response(stored: str, missing: str, wrong_type: str) -> FileResponse:
    """Serve a JPEG or PNG a database row names.

    A relative path or a symlink put in a file's place is refused, and the content
    decides the type.
    """
    path = Path(stored)
    try:
        if not path.is_absolute() or path.is_symlink() or not path.is_file():
            raise OSError
        with path.open("rb") as file:
            head = file.read(8)
    except (OSError, ValueError):
        raise HTTPException(status_code=404, detail=missing) from None
    for magic, media_type in _ORIGINAL_TYPES.items():
        if head.startswith(magic):
            return FileResponse(
                path, media_type=media_type, headers={"X-Content-Type-Options": "nosniff"}
            )
    raise HTTPException(status_code=415, detail=wrong_type)


@router.get("/{image_id}/file", response_class=FileResponse)
def get_original(image_id: int, db: DBSession = Depends(get_db)):
    """The original photo, when it is a JPEG or PNG that is still on disk.

    The path comes from the database row alone. Originals live wherever they were
    imported from, so there is no one directory to confine them to; a relative path
    or a symlink put in a file's place is refused, and the content decides the type.
    """
    img = db.query(Image).filter(Image.id == image_id).first()
    if not img:
        raise HTTPException(status_code=404, detail="Image not found")
    return stored_picture_response(
        img.filepath, "Original file not found", "Original is not a JPEG or PNG"
    )


@router.get("/{image_id}/thumb")
def get_thumb(image_id: int, db: DBSession = Depends(get_db)):
    """Redirect to the web-accessible thumbnail for an image, made larger first if it is old.

    The frontend resolves every thumbnail through this endpoint so a single
    policy handles relative processed/ paths, absolute under-processed
    paths, and absolute app-data paths on macOS (#857); clients must never
    reconstruct thumbnail URLs from raw ``thumb_path`` values.
    """
    img = db.query(Image).filter(Image.id == image_id).first()
    if not img:
        raise HTTPException(status_code=404, detail="Image not found")
    if not img.thumb_path:
        raise HTTPException(status_code=404, detail="Thumbnail not found")
    thumb_path = Path(img.thumb_path)
    processed_dir = Path(get_config().processed_dir).resolve()
    if thumb_path.is_absolute():
        try:
            thumb_path = Path("processed") / thumb_path.resolve().relative_to(processed_dir)
        except (ValueError, OSError):
            # Absolute thumbnail outside the served processed directory
            # (macOS app-data layout, Windows drives): map by basename — but
            # only when that exact file exists, so a missing or colliding
            # basename produces an explicit 404 instead of an unexplained
            # static-mount miss (#876).
            fallback = processed_dir / thumb_path.name
            if not fallback.is_file():
                raise HTTPException(
                    status_code=404, detail="Thumbnail file not found on disk"
                ) from None
            thumb_path = Path("processed") / thumb_path.name
    file = processed_dir.joinpath(*thumb_path.parts[1:]).resolve()
    if file.is_relative_to(processed_dir) and file.is_file():
        renew_thumbnail(file, Path(img.filepath))
    # The size is for the browser, which may still have the smaller copy under the plain address.
    return RedirectResponse(f"/{thumb_path.as_posix()}?px={THUMBNAIL_PX}")
