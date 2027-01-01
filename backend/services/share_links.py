"""Signed, time-limited share links for public read-only reconstruction access."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from backend.services.reconstruction.paths import stored_thumbnail

SHARE_LINK_EXPIRY_S = 7 * 24 * 3600  # 7 days default
SHARE_LINK_PREFIX = "tfm_share_"
UNLOCK_COOKIE_NAME = "tfm_share_unlock"
PASSWORD_SCRYPT_N = 2**14


_SIGNING_KEY_BYTES = 64
_SIGNING_KEY_MODE = 0o600
# A concurrent creator writes its key right after its exclusive create; give it that long.
_SIGNING_KEY_READ_ATTEMPTS = 20
_SIGNING_KEY_READ_DELAY_S = 0.05


def _read_signing_key(key_path: Path) -> bytes:
    """Read an existing key, waiting briefly if another process has not written it yet."""
    for attempt in range(_SIGNING_KEY_READ_ATTEMPTS):
        key = key_path.read_bytes()
        if key:
            return key
        if attempt + 1 < _SIGNING_KEY_READ_ATTEMPTS:
            time.sleep(_SIGNING_KEY_READ_DELAY_S)
    raise RuntimeError(
        f"Share signing key {key_path} is empty; delete it so a new key can be created "
        "(existing share links will stop working)."
    )


def _signing_key() -> bytes:
    """Derive a stable HMAC key from a random secret stored on disk.

    Creates ``.share_signing_key`` in the config directory on first call,
    similar to how Flask's ``SECRET_KEY`` bootstraps itself. The file is
    created exclusively with owner-only permissions, so it is never readable
    by other users and a process that loses a creation race uses the winner's
    key instead of overwriting it.
    """
    from backend.core.config import get_config

    cfg = get_config()
    key_path = Path(cfg.exports_dir).parent / ".share_signing_key"
    try:
        return _read_signing_key(key_path)
    except FileNotFoundError:
        pass
    raw = secrets.token_bytes(_SIGNING_KEY_BYTES)
    key_path.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(key_path, flags, _SIGNING_KEY_MODE)
    except FileExistsError:
        return _read_signing_key(key_path)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
    except BaseException:
        # Never leave a partial key behind for the next process to sign with.
        key_path.unlink(missing_ok=True)
        raise
    return raw


@dataclass(frozen=True)
class ShareToken:
    reconstruction_id: int
    session_id: int | None
    issued_at: float
    expires_at: float

    @property
    def expired(self) -> bool:
        return time.time() > self.expires_at


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64url_decode(s: str) -> bytes:
    # Add padding back.
    pad = 4 - len(s) % 4
    if pad != 4:
        s += "=" * pad
    return base64.urlsafe_b64decode(s)


def create_share_token(
    reconstruction_id: int,
    session_id: int | None = None,
    *,
    expiry_s: int = SHARE_LINK_EXPIRY_S,
) -> str:
    """Build a signed, time-limited share token string.

    The token is an opaque HMAC-signed blob.  The caller prepends
    ``SHARE_LINK_PREFIX`` for routing and hands it back in a share URL.
    """
    now = time.time()
    payload = {
        "rid": reconstruction_id,
        "sid": session_id,
        "iat": int(now),
        "exp": int(now + expiry_s),
    }
    payload_json = json.dumps(payload, separators=(",", ":")).encode()
    sig = hmac.digest(_signing_key(), payload_json, hashlib.sha256)
    return _b64url(payload_json) + "." + _b64url(sig)


def parse_share_token(token: str) -> ShareToken:
    """Validate and decode a share token.

    Returns:
        ``ShareToken`` on success.

    Raises:
        ``ValueError`` if the token is malformed, the signature doesn't match,
        or the token has expired.
    """
    if "." not in token:
        raise ValueError("Malformed token")
    payload_b64, sig_b64 = token.rsplit(".", 1)
    payload_bytes = _b64url_decode(payload_b64)
    expected_sig = hmac.digest(_signing_key(), payload_bytes, hashlib.sha256)
    actual_sig = _b64url_decode(sig_b64)
    if _b64url(actual_sig) != sig_b64 or not hmac.compare_digest(expected_sig, actual_sig):
        raise ValueError("Invalid token signature")
    try:
        data = json.loads(payload_bytes)
    except json.JSONDecodeError as exc:
        raise ValueError("Malformed token payload") from exc
    token_obj = ShareToken(
        reconstruction_id=int(data["rid"]),
        session_id=data.get("sid"),
        issued_at=float(data["iat"]),
        expires_at=float(data["exp"]),
    )
    if token_obj.expired:
        raise ValueError("Token expired")
    return token_obj


def now_utc() -> datetime:
    """Return a timezone-aware UTC timestamp.

    This used to strip tzinfo to stay "SQLite-friendly", which is what the
    ``UtcDateTime`` column type now handles: aware values are converted on write
    and re-attached on read. Keeping it naive here would compare naive in-memory
    values against aware ones loaded from the database.
    """
    return datetime.now(UTC)


def create_opaque_token() -> str:
    """Create an unguessable URL-safe token for a persisted link or session."""
    return secrets.token_urlsafe(32)


def token_hash(token: str) -> str:
    """Hash a bearer token before storing or comparing it."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def hash_password(password: str) -> str:
    """Salt and hash a password using only stdlib scrypt."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"), salt=salt, n=PASSWORD_SCRYPT_N, r=8, p=1
    )
    return f"{salt.hex()}${digest.hex()}"


def verify_password(password: str, encoded: str) -> bool:
    """Constant-time verification of a value returned by :func:`hash_password`."""
    try:
        salt_hex, expected_hex = encoded.split("$", 1)
        actual = hashlib.scrypt(
            password.encode("utf-8"), salt=bytes.fromhex(salt_hex), n=PASSWORD_SCRYPT_N, r=8, p=1
        )
        return hmac.compare_digest(actual.hex(), expected_hex)
    except (TypeError, ValueError):
        return False


def build_public_viewer_payload(
    rec: Any,
    *,
    available: Callable[[str | None], bool],
    title: str | None = None,
    flown_at: datetime | None = None,
    legacy: bool = False,
) -> dict:
    """Return a read-only payload for the public viewer.

    The response NEVER includes filesystem paths — only curated metadata
    and relative download URLs that the public viewer routes resolve.
    """
    picture = rec.thumb_path and stored_thumbnail(rec.thumb_path)
    return {
        "title": title,
        "flown_at": flown_at.isoformat() if flown_at else None,
        "finished_at": rec.completed_at.isoformat() if rec.completed_at else None,
        "picture": f"/share/{rec.id}/picture" if available(picture and str(picture)) else None,
        "reconstruction_id": rec.id,
        "session_id": rec.session_id,
        "status": rec.status,
        "frames_used": rec.frames_used,
        "frames_registered": rec.frames_registered,
        "gaussian_count": rec.gaussian_count,
        "psnr": rec.psnr,
        "ssim": rec.ssim,
        "artifacts": {
            "splat": f"/share/{rec.id}/splat?lod=full" if available(rec.splat_path) else None,
            "splat_preview": (
                f"/share/{rec.id}/splat?lod=preview" if available(rec.splat_preview_path) else None
            ),
            "pointcloud": (
                f"/share/{rec.id}/pointcloud" if available(rec.pointcloud_path) else None
            ),
            "mesh_glb": (
                f"/share/{rec.id}/mesh?format=glb" if available(rec.mesh_glb_path) else None
            ),
            "mesh_obj": (
                f"/share/{rec.id}/mesh?format=obj" if available(rec.mesh_obj_path) else None
            ),
        },
        # The frontend only appends a query token for pre-#376 signed links.
        # New artifact URLs rely on the scoped HttpOnly cookie instead.
        "legacy_token_required": legacy,
    }
