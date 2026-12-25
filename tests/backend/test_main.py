from __future__ import annotations

import os
import re

import pytest
from fastapi.routing import iter_route_contexts

from backend.core.config import get_config, get_deployment_config, load_config
from backend.main import app, processed_dir


def test_processed_dir_resolves_via_config():
    assert processed_dir == os.path.abspath(get_config().processed_dir)


def test_running_app_keeps_the_processed_dir_it_serves(tmp_path, monkeypatch):
    """A changed processed_dir must not split writes from the /processed mount (#966)."""
    (tmp_path / "config.yaml").write_text("processed_dir: ./moved\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)

    assert load_config().processed_dir == processed_dir


def test_cors_uses_deployment_profile():
    cors = next(
        middleware
        for middleware in app.user_middleware
        if middleware.cls.__name__ == "CORSMiddleware"
    )
    assert cors.kwargs["allow_origins"] == get_deployment_config()["cors_origins"]


# ---------------------------------------------------------------------------
# Host header pinning (DNS rebinding)
# ---------------------------------------------------------------------------


def test_health_allows_loopback_host(client):
    resp = client.get("/health", headers={"Host": "127.0.0.1:8000"})
    assert resp.status_code == 200


def test_rejects_unknown_host_header(client):
    """CORS does not stop DNS rebinding: an attacker page on a domain that re-resolves
    to 127.0.0.1 is same-origin with the loopback API, and every route is
    unauthenticated by default. Browsers cannot set Host, so pinning it closes that.
    """
    resp = client.get("/health", headers={"Host": "evil.test"})
    assert resp.status_code == 400


def test_rejects_unknown_host_on_a_data_route(client):
    # /settings leaks the absolute imports_dir, which is step one of the upload →
    # restore → download chain. It must be unreachable from a rebound origin too.
    resp = client.get("/settings", headers={"Host": "attacker.example"})
    assert resp.status_code == 400


# ---------------------------------------------------------------------------
# Actions started by another website
# ---------------------------------------------------------------------------

_DEV_ORIGIN = "http://localhost:5173"
_FOREIGN = "https://evil.example"

# (request headers, may the action run)
_SENDERS = {
    "script or curl": ({}, True),
    "the app itself": ({"Sec-Fetch-Site": "same-origin", "Origin": "http://testserver"}, True),
    "behind a proxy that rewrites Host": (
        {"Sec-Fetch-Site": "same-origin", "Origin": "https://mapper.example"},
        True,
    ),
    "typed address": ({"Sec-Fetch-Site": "none"}, True),
    "dev server": ({"Sec-Fetch-Site": "same-site", "Origin": _DEV_ORIGIN}, True),
    "configured cross-site": ({"Sec-Fetch-Site": "cross-site", "Origin": _DEV_ORIGIN}, True),
    "plain HTTP, same address": ({"Origin": "http://testserver"}, True),
    "plain HTTP, host and port": (
        {"Host": "localhost:8000", "Origin": "http://localhost:8000"},
        True,
    ),
    "plain HTTP, configured": ({"Origin": _DEV_ORIGIN}, True),
    "another website": ({"Sec-Fetch-Site": "cross-site", "Origin": _FOREIGN}, False),
    "another port on this machine": (
        {"Sec-Fetch-Site": "same-site", "Origin": "http://localhost:9999"},
        False,
    ),
    "another website, no Origin": ({"Sec-Fetch-Site": "cross-site"}, False),
    "sandboxed page": ({"Sec-Fetch-Site": "cross-site", "Origin": "null"}, False),
    "plain HTTP, another website": ({"Origin": _FOREIGN}, False),
    "plain HTTP, another port": (
        {"Host": "localhost:8000", "Origin": "http://localhost:9999"},
        False,
    ),
    "plain HTTP, null": ({"Origin": "null"}, False),
}

# None of these changes anything when let through: each names a row that does not exist
# or only parses its input.
_ACTIONS = {
    "no body": ("POST", "/sessions/999999/archive", {}),
    "form upload": ("POST", "/srt/process", {"files": {"file": ("a.srt", b"", "text/plain")}}),
    "JSON": ("POST", "/projects/", {"json": {}}),
    "delete": ("DELETE", "/projects/999999", {}),
}


@pytest.mark.parametrize("action", _ACTIONS)
@pytest.mark.parametrize("sender", _SENDERS)
def test_only_the_app_and_non_browsers_may_act(client, sender, action):
    headers, allowed = _SENDERS[sender]
    method, path, kwargs = _ACTIONS[action]

    resp = client.request(method, path, headers=headers, **kwargs)

    if allowed:
        assert resp.status_code != 403, resp.text
    else:
        assert resp.status_code == 403
        assert "cors_origins" in resp.json()["detail"]


def test_every_action_route_refuses_another_website_before_routing(client, monkeypatch):
    async def reached(scope, receive, send):
        raise AssertionError(f"reached routing: {scope['method']} {scope['path']}")

    monkeypatch.setattr(app.router, "middleware_stack", reached)
    actions = [
        (method, re.sub(r"{[^}]+}", "1", route.path))
        for route in iter_route_contexts(app.routes)
        for method in (route.methods or ())
        if method not in ("GET", "HEAD", "OPTIONS")
    ]
    actions.append(("POST", "/processed/file"))
    assert len(actions) > 50

    for method, path in actions:
        resp = client.request(
            method, path, headers={"Origin": _FOREIGN, "Sec-Fetch-Site": "cross-site"}
        )
        assert resp.status_code == 403, f"{method} {path}"


def test_reading_and_preflights_are_left_alone(client):
    foreign = {"Origin": _FOREIGN, "Sec-Fetch-Site": "cross-site"}
    assert client.get("/health", headers=foreign).status_code == 200
    assert client.head("/health", headers=foreign).status_code != 403

    preflight = client.options(
        "/projects/1",
        headers={
            "Origin": _DEV_ORIGIN,
            "Sec-Fetch-Site": "same-site",
            "Access-Control-Request-Method": "DELETE",
        },
    )
    assert preflight.status_code == 200
    assert preflight.headers["access-control-allow-origin"] == _DEV_ORIGIN
