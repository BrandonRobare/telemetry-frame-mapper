from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest

import backend.routers.reconstruction as reconstruction_router
import backend.routers.webodm as webodm_router
from backend.core.config import get_webodm_config
from backend.db.models import Image
from backend.db.models import Session as SessionModel
from backend.services.webodm import (
    WebODMError,
    cancel_task,
    create_project,
    create_task,
    download_asset,
    get_task,
)


def _config(**overrides):
    return {
        "enabled": True,
        "url": "https://webodm.example.test",
        "jwt_env": "WEBODM_TEST_JWT",
        "timeout_seconds": 5,
        "allow_insecure_http": False,
        **overrides,
    }


def test_webodm_config_is_disabled_and_secret_free_by_default(tmp_path):
    path = tmp_path / "config.yaml"
    path.write_text("webodm:\n  enabled: true\n  url: https://webodm.example.test\n")

    config = get_webodm_config(str(path))

    assert config["enabled"] is True
    assert config["jwt_env"] == "WEBODM_JWT"
    assert "jwt" not in config


def test_webodm_client_uses_documented_project_task_and_poll_contract(tmp_path, monkeypatch):
    monkeypatch.setenv("WEBODM_TEST_JWT", "test-secret")
    first, second = tmp_path / "one.jpg", tmp_path / "two.jpg"
    first.write_bytes(b"one")
    second.write_bytes(b"two")
    responses = [
        httpx.Response(
            201,
            json={"id": 17},
            request=httpx.Request("POST", "https://webodm.example.test/api/projects/"),
        ),
        httpx.Response(
            201,
            json={"id": 23},
            request=httpx.Request("POST", "https://webodm.example.test/api/projects/17/tasks/"),
        ),
        httpx.Response(
            200,
            json={"id": 23, "project": 17, "status": 20},
            request=httpx.Request("GET", "https://webodm.example.test/api/projects/17/tasks/23/"),
        ),
    ]

    with patch("backend.services.webodm.httpx.request", side_effect=responses) as request:
        assert create_project(_config(), "Mission") == 17
        assert (
            create_task(
                _config(), 17, "Task", [first, second], [{"name": "fast-orthophoto", "value": True}]
            )
            == 23
        )
        assert get_task(_config(), 17, 23)["status"] == 20

    project, task, poll = request.call_args_list
    assert project.args == ("POST", "https://webodm.example.test/api/projects/")
    assert project.kwargs["headers"] == {"Authorization": "JWT test-secret"}
    assert project.kwargs["data"] == {"name": "Mission"}
    assert task.args == ("POST", "https://webodm.example.test/api/projects/17/tasks/")
    assert task.kwargs["data"] == {
        "name": "Task",
        "options": '[{"name": "fast-orthophoto", "value": true}]',
    }
    assert [part[0] for part in task.kwargs["files"]] == ["images", "images"]
    assert poll.args == ("GET", "https://webodm.example.test/api/projects/17/tasks/23/")


class _StreamedResponse:
    """A streaming response that has no ``.content``, so buffering would fail."""

    def __init__(self, chunks, error=None):
        self._chunks = chunks
        self._error = error

    def raise_for_status(self):
        return self

    def iter_bytes(self):
        yield from self._chunks
        if self._error is not None:
            raise self._error


def _fake_stream(response, calls):
    @contextmanager
    def stream(*args, **kwargs):
        calls.append((args, kwargs))
        yield response

    return stream


def test_webodm_download_streams_to_disk_without_buffering_the_asset(tmp_path, monkeypatch):
    monkeypatch.setenv("WEBODM_TEST_JWT", "test-secret")
    calls = []
    response = _StreamedResponse([b"geo", b"tiff"])

    with (
        patch("backend.services.webodm.httpx.stream", _fake_stream(response, calls)),
        patch("backend.services.webodm.httpx.request") as request,
    ):
        saved = download_asset(_config(), 17, 23, "orthophoto.tif", tmp_path / "exports")

    assert saved.read_bytes() == b"geotiff"
    request.assert_not_called()
    (args, kwargs) = calls[0]
    assert args == (
        "GET",
        "https://webodm.example.test/api/projects/17/tasks/23/download/orthophoto.tif",
    )
    assert kwargs["headers"] == {"Authorization": "JWT test-secret"}
    assert kwargs["timeout"] == 5
    assert not list(saved.parent.glob("*.part"))


def test_webodm_download_reports_and_cleans_up_a_failed_transfer(tmp_path, monkeypatch):
    monkeypatch.setenv("WEBODM_TEST_JWT", "test-secret")
    response = _StreamedResponse([b"geo"], error=httpx.ReadError("connection reset"))

    with (
        patch("backend.services.webodm.httpx.stream", _fake_stream(response, [])),
        pytest.raises(WebODMError, match="WebODM request failed"),
    ):
        download_asset(_config(), 17, 23, "orthophoto.tif", tmp_path / "exports")

    assert not list((tmp_path / "exports").glob("*"))


def test_webodm_get_task_rejects_mismatched_response_identity(monkeypatch):
    monkeypatch.setenv("WEBODM_TEST_JWT", "test-secret")
    response = httpx.Response(
        200,
        json={"id": 24, "project": 17, "status": 20},
        request=httpx.Request("GET", "https://webodm.example.test/api/projects/17/tasks/23/"),
    )
    with (
        patch("backend.services.webodm.httpx.request", return_value=response),
        pytest.raises(WebODMError, match="identity did not match"),
    ):
        get_task(_config(), 17, 23)


def test_webodm_download_rejects_traversal_asset(tmp_path):
    with pytest.raises(WebODMError, match="supported mapping filename"):
        download_asset(_config(), 17, 23, "../escape.tif", tmp_path / "exports")


def test_webodm_cancel_uses_documented_endpoint(monkeypatch):
    monkeypatch.setenv("WEBODM_TEST_JWT", "test-secret")
    response = httpx.Response(
        200,
        json={},
        request=httpx.Request(
            "POST", "https://webodm.example.test/api/projects/17/tasks/23/cancel/"
        ),
    )
    with patch("backend.services.webodm.httpx.request", return_value=response) as request:
        cancel_task(_config(), 17, 23)

    assert request.call_args.args == (
        "POST",
        "https://webodm.example.test/api/projects/17/tasks/23/cancel/",
    )


def test_webodm_client_rejects_disabled_missing_token_and_unsafe_url(monkeypatch):
    with pytest.raises(WebODMError, match="disabled"):
        create_project(_config(enabled=False), "Mission")
    with pytest.raises(WebODMError, match="missing"):
        create_project(_config(), "Mission")
    monkeypatch.setenv("WEBODM_TEST_JWT", "token")
    with pytest.raises(WebODMError, match="HTTPS"):
        create_project(_config(url="http://webodm.example.test"), "Mission")


def test_reconstruction_backends_make_webodm_opt_in_and_secret_free(client, monkeypatch):
    monkeypatch.setattr(reconstruction_router, "get_webodm_config", lambda: _config(enabled=False))
    unavailable = client.get("/reconstruction/backends").json()["backends"]
    assert unavailable[0]["id"] == "colmap"
    assert unavailable[0]["available"] is True
    assert unavailable[1] == {
        "id": "webodm",
        "available": False,
        "detail": "WebODM connection is unavailable; review configuration and server logs.",
    }

    monkeypatch.setenv("WEBODM_TEST_JWT", "test-secret")
    monkeypatch.setattr(reconstruction_router, "get_webodm_config", _config)
    available = client.get("/reconstruction/backends").json()["backends"]
    assert available[1]["id"] == "webodm"
    assert available[1]["available"] is True
    assert "test-secret" not in available[1]["detail"]


def _db(client):
    from backend.main import app

    return app.state.test_db_session


def test_submit_session_task_and_status_are_explicit(client, tmp_path, monkeypatch):
    image_paths = []
    for filename in ("one.jpg", "two.jpg"):
        path = tmp_path / filename
        path.write_bytes(b"jpg")
        image_paths.append(path)
    db = _db(client)
    session = SessionModel(name="Mission", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.add_all(
        [
            Image(session_id=session.id, filename=path.name, filepath=str(path), usable=True)
            for path in image_paths
        ]
    )
    db.commit()
    monkeypatch.setattr(webodm_router, "get_webodm_config", _config)

    with (
        patch.object(webodm_router, "create_project", return_value=17),
        patch.object(webodm_router, "create_task", return_value=23),
    ):
        submitted = client.post(
            f"/webodm/sessions/{session.id}/tasks",
            json={"options": [{"name": "fast-orthophoto", "value": True}]},
        )
    assert submitted.status_code == 201
    assert submitted.json() == {"project_id": 17, "task_id": 23, "images_submitted": 2}

    with patch.object(
        webodm_router,
        "get_task",
        return_value={"status": 30, "last_error": "not enough images", "available_assets": []},
    ):
        status = client.get("/webodm/projects/17/tasks/23")
    assert status.json()["status_name"] == "failed"
    assert status.json()["error"] == "not enough images"


def test_reconstruction_start_can_submit_the_webodm_backend(client, tmp_path, monkeypatch):
    image_paths = []
    for filename in ("one.jpg", "two.jpg"):
        path = tmp_path / filename
        path.write_bytes(b"jpg")
        image_paths.append(path)
    db = _db(client)
    session = SessionModel(name="Mission", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.add_all(
        [
            Image(session_id=session.id, filename=path.name, filepath=str(path), usable=True)
            for path in image_paths
        ]
    )
    db.commit()
    monkeypatch.setattr(reconstruction_router, "get_webodm_config", _config)
    with (
        patch.object(reconstruction_router, "validate_connection_config"),
        patch.object(reconstruction_router, "create_project", return_value=17),
        patch.object(reconstruction_router, "create_task", return_value=23) as create,
    ):
        response = client.post(
            "/reconstruction/start",
            json={
                "session_id": session.id,
                "backend": "webodm",
                "webodm_options": [{"name": "fast-orthophoto", "value": True}],
            },
        )
    assert response.status_code == 201
    assert response.json() == {
        "backend": "webodm",
        "session_id": session.id,
        "project_id": 17,
        "task_id": 23,
        "images_submitted": 2,
        "status_url": "/webodm/projects/17/tasks/23",
        "results_url": "/webodm/projects/17/tasks/23/results",
    }
    assert create.call_args.args[-1] == [{"name": "fast-orthophoto", "value": True}]


def test_reconstruction_start_webodm_fails_clearly_when_not_configured(client, monkeypatch):
    monkeypatch.setattr(reconstruction_router, "get_webodm_config", lambda: _config(enabled=False))
    response = client.post("/reconstruction/start", json={"session_id": 1, "backend": "webodm"})
    assert response.status_code == 422
    assert response.json()["detail"] == "WebODM integration is disabled in config.yaml"


def test_pull_results_requires_completed_task_and_saves_to_exports(client, tmp_path, monkeypatch):
    monkeypatch.setattr(webodm_router, "get_webodm_config", _config)
    config = type("Cfg", (), {"exports_dir": str(tmp_path / "exports")})()
    monkeypatch.setattr(webodm_router, "get_config", lambda: config)
    with patch.object(
        webodm_router,
        "get_task",
        return_value={"id": 23, "project": 17, "status": 20},
    ):
        assert client.post("/webodm/projects/17/tasks/23/results", json={}).status_code == 409
    output = tmp_path / "exports" / "downloaded" / "orthophoto.tif"
    with (
        patch.object(
            webodm_router,
            "get_task",
            return_value={
                "id": 23,
                "project": 17,
                "status": 40,
                "available_assets": ["orthophoto.tif"],
            },
        ),
        patch.object(webodm_router, "download_asset", return_value=output) as download,
    ):
        responses = [
            client.post(
                "/webodm/projects/17/tasks/23/results",
                json={"assets": ["orthophoto.tif"]},
            )
            for _ in range(2)
        ]
    assert [response.status_code for response in responses] == [200, 200]
    assert all(response.json()["saved_assets"] == [str(output)] for response in responses)
    expected_dir = tmp_path / "exports" / "webodm" / "17" / "23"
    assert [call.args[-1] for call in download.call_args_list] == [expected_dir, expected_dir]


def test_upload_files_are_opened_one_at_a_time(tmp_path, monkeypatch):
    from backend.services import webodm

    paths = [tmp_path / f"{index}.jpg" for index in range(3)]
    for index, path in enumerate(paths):
        path.write_bytes(bytes([index]) * 100_000)
    handles = []
    most_open = 0
    real_open = Path.open

    def tracking_open(self, *args, **kwargs):
        handles.append(real_open(self, *args, **kwargs))
        return handles[-1]

    def consume_upload(method, url, *, headers, timeout, data, files):
        nonlocal most_open
        request = httpx.Request(method, url, data=data, files=files)
        size = 0
        for chunk in request.stream:
            size += len(chunk)
            most_open = max(most_open, sum(not handle.closed for handle in handles))
        assert size == int(request.headers["Content-Length"])
        return httpx.Response(201, json={"id": 5}, request=request)

    monkeypatch.setattr(Path, "open", tracking_open)
    monkeypatch.setattr(webodm.httpx, "request", consume_upload)
    monkeypatch.setenv("WEBODM_JWT", "test-token")
    config = {"enabled": True, "url": "https://webodm.example.test", "timeout_seconds": 5}
    assert webodm.create_task(config, 1, "task", paths, []) == 5
    assert most_open == 1
    assert len(handles) == 3 and all(handle.closed for handle in handles)


def test_webodm_download_hides_the_path_when_the_asset_cannot_be_saved(
    tmp_path, monkeypatch, caplog
):
    monkeypatch.setenv("WEBODM_TEST_JWT", "test-secret")
    error = OSError(28, "No space left on device", "/srv/private/orthophoto.tif")

    with (
        patch(
            "backend.services.webodm.httpx.stream",
            _fake_stream(_StreamedResponse([b"geo"], error=error), []),
        ),
        pytest.raises(WebODMError, match="^Unable to save WebODM asset$"),
    ):
        download_asset(_config(), 17, 23, "orthophoto.tif", tmp_path / "exports")

    assert "/srv/private/orthophoto.tif" in caplog.text
    assert not list((tmp_path / "exports").glob("*"))
