"""Minimal, opt-in HTTP client for the documented WebODM API."""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

_ASSET_FILENAMES = {
    "orthophoto.tif": "orthophoto.tif",
    "georeferenced_model.las": "georeferenced_model.las",
    "georeferenced_model.ply": "georeferenced_model.ply",
}


class WebODMError(RuntimeError):
    """WebODM is unavailable, misconfigured, or returned an invalid response."""


def validate_connection_config(config: dict) -> None:
    """Fail fast when the operator has not enabled a usable WebODM connection.

    This deliberately performs no network I/O.  Call it before queueing or
    presenting WebODM as an available reconstruction backend.
    """
    _base_url(config)
    _headers(config)


def _base_url(config: dict) -> str:
    if not config.get("enabled"):
        raise WebODMError("WebODM integration is disabled in config.yaml")
    url = str(config.get("url", ""))
    parsed = urlparse(url)
    if parsed.scheme not in {"https", "http"} or not parsed.netloc or parsed.username:
        raise WebODMError("WebODM URL must be an absolute URL without user credentials")
    if parsed.path not in {"", "/"} or parsed.params or parsed.query or parsed.fragment:
        raise WebODMError("WebODM URL must be the server origin, without an API path")
    if parsed.scheme != "https" and not config.get("allow_insecure_http"):
        raise WebODMError(
            "WebODM URL must use HTTPS (set allow_insecure_http only for development)"
        )
    return url.rstrip("/")


def _headers(config: dict) -> dict[str, str]:
    name = str(config.get("jwt_env", "WEBODM_JWT"))
    token = os.environ.get(name, "").strip()
    if not token:
        raise WebODMError(f"WebODM JWT is missing from environment variable {name}")
    return {"Authorization": f"JWT {token}"}


def _request(config: dict, method: str, path: str, **kwargs) -> httpx.Response:
    try:
        response = httpx.request(
            method,
            f"{_base_url(config)}{path}",
            headers=_headers(config),
            timeout=config["timeout_seconds"],
            **kwargs,
        )
        response.raise_for_status()
        return response
    except httpx.HTTPError as exc:
        raise WebODMError(f"WebODM request failed: {exc}") from exc


@contextmanager
def _stream(config: dict, method: str, path: str, **kwargs) -> Iterator[httpx.Response]:
    """Open a response whose body is consumed in chunks rather than buffered."""
    try:
        with httpx.stream(
            method,
            f"{_base_url(config)}{path}",
            headers=_headers(config),
            timeout=config["timeout_seconds"],
            **kwargs,
        ) as response:
            response.raise_for_status()
            yield response
    except httpx.HTTPError as exc:
        raise WebODMError(f"WebODM request failed: {exc}") from exc


def _json(response: httpx.Response) -> dict:
    try:
        body = response.json()
    except ValueError as exc:
        raise WebODMError("WebODM returned invalid JSON") from exc
    if not isinstance(body, dict):
        raise WebODMError("WebODM returned a non-object JSON response")
    return body


def create_project(config: dict, name: str) -> int:
    body = _json(_request(config, "POST", "/api/projects/", data={"name": name}))
    project_id = body.get("id")
    if not isinstance(project_id, int):
        raise WebODMError("WebODM project response did not include an integer id")
    return project_id


class _LazyFile:
    """An upload that opens on first read and closes at EOF, so one image is open at a time."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._handle: BinaryIO | None = None

    def tell(self) -> int:
        return self._handle.tell() if self._handle else 0

    def seek(self, offset: int, whence: int = os.SEEK_SET) -> int:
        if self._handle is None and whence == os.SEEK_END:
            return self._path.stat().st_size + offset
        self.close()
        return offset

    def read(self, size: int = -1) -> bytes:
        if self._handle is None:
            self._handle = self._path.open("rb")
        chunk = self._handle.read(size)
        if not chunk or size < 0:
            self.close()
        return chunk

    def close(self) -> None:
        if self._handle is not None:
            self._handle.close()
            self._handle = None


def create_task(
    config: dict, project_id: int, name: str, images: list[Path], options: list[dict]
) -> int:
    if len(images) < 2:
        raise WebODMError("WebODM requires at least two images per task")
    files = [("images", (image.name, _LazyFile(image), "image/jpeg")) for image in images]
    try:
        body = _json(
            _request(
                config,
                "POST",
                f"/api/projects/{project_id}/tasks/",
                data={"name": name, "options": json.dumps(options)},
                files=files,
            )
        )
    finally:
        for _, (_, lazy, _) in files:
            lazy.close()
    task_id = body.get("id")
    if not isinstance(task_id, int):
        raise WebODMError("WebODM task response did not include an integer id")
    return task_id


def get_task(config: dict, project_id: int, task_id: int) -> dict:
    task = _json(_request(config, "GET", f"/api/projects/{project_id}/tasks/{task_id}/"))
    if type(task.get("project")) is not int or type(task.get("id")) is not int:
        raise WebODMError("WebODM task response did not include integer project and task ids")
    if task["project"] != project_id or task["id"] != task_id:
        raise WebODMError("WebODM task response identity did not match the requested task")
    return task


def cancel_task(config: dict, project_id: int, task_id: int) -> None:
    _request(config, "POST", f"/api/projects/{project_id}/tasks/{task_id}/cancel/")


def download_asset(
    config: dict, project_id: int, task_id: int, asset: str, output_dir: Path
) -> Path:
    filename = _ASSET_FILENAMES.get(asset)
    if filename is None:
        raise WebODMError("WebODM asset is not a supported mapping filename")
    destination = output_dir / filename
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(destination.suffix + ".part")
    path = f"/api/projects/{project_id}/tasks/{task_id}/download/{filename}"
    try:
        with _stream(config, "GET", path) as response, temporary.open("wb") as out:
            for chunk in response.iter_bytes():
                out.write(chunk)
        temporary.replace(destination)
    except OSError as exc:
        temporary.unlink(missing_ok=True)
        logger.exception("Unable to save WebODM asset %s", destination)
        raise WebODMError("Unable to save WebODM asset") from exc
    except WebODMError:
        temporary.unlink(missing_ok=True)
        raise
    return destination
