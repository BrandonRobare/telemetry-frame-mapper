from __future__ import annotations

import pytest

from backend.core.config import get_deployment_config
from backend.services.share_links import hash_password


def test_environment_bind_is_rejected_without_authentication(tmp_path, monkeypatch):
    path = tmp_path / "config.yaml"
    path.write_text("deployment:\n  host: 127.0.0.1\n")
    monkeypatch.setenv("DEPLOYMENT_HOST", "0.0.0.0")

    with pytest.raises(ValueError, match="not loopback but no authentication"):
        get_deployment_config(str(path))


def test_environment_bind_is_allowed_with_pin_lock(tmp_path, monkeypatch):
    path = tmp_path / "config.yaml"
    path.write_text(
        "deployment:\n  host: 127.0.0.1\n"
        "pin_lock:\n  enabled: true\n  pin_hash_env: TEST_PIN_HASH\n"
    )
    monkeypatch.setenv("DEPLOYMENT_HOST", "0.0.0.0")
    monkeypatch.setenv("TEST_PIN_HASH", hash_password("1234"))

    assert get_deployment_config(str(path))["host"] == "0.0.0.0"


_HOST = "deployment.host must be an IP address or hostname"
_PORT = "deployment.port must be an integer from 1 to 65535"
_ORIGINS_EMPTY = "deployment.cors_origins must be a non-empty list of HTTP origins"
_ORIGINS = "deployment.cors_origins must contain HTTP(S) origins without paths"
_HOSTS = "deployment.allowed_hosts must be a list of hostnames"


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("host: 5", _HOST),
        ("host: ''", _HOST),
        ("host: 'bad_host'", _HOST),
        ("host: '-bad.example'", _HOST),
        ("allow_unauthenticated_lan: maybe", "deployment.allow_unauthenticated_lan must be true"),
        ("port: true", _PORT),
        ("port: abc", _PORT),
        ("port: 70000", _PORT),
        ("cors_origins: []", _ORIGINS_EMPTY),
        ("cors_origins: http://a.example", _ORIGINS_EMPTY),
        ("cors_origins: [5]", _ORIGINS),
        ("cors_origins: ['http://a.example:abc']", _ORIGINS),
        ("cors_origins: ['ftp://a.example']", _ORIGINS),
        ("cors_origins: ['http://a.example/path']", _ORIGINS),
        ("allowed_hosts: host", _HOSTS),
        ("allowed_hosts: ['  ']", _HOSTS),
        # The earlier check wins when several fields are wrong.
        ("host: 5\n  port: abc", _HOST),
        ("port: abc\n  cors_origins: []", _PORT),
        ("cors_origins: []\n  allowed_hosts: host", _ORIGINS_EMPTY),
    ],
)
def test_invalid_deployment_values_are_rejected(tmp_path, monkeypatch, body, message):
    monkeypatch.delenv("DEPLOYMENT_HOST", raising=False)
    path = tmp_path / "config.yaml"
    path.write_text(f"deployment:\n  {body}\n")

    with pytest.raises(ValueError, match=message.replace("(", r"\(").replace(")", r"\)")):
        get_deployment_config(str(path))


def test_deployment_values_are_normalised(tmp_path, monkeypatch):
    monkeypatch.delenv("DEPLOYMENT_HOST", raising=False)
    path = tmp_path / "config.yaml"
    path.write_text(
        "deployment:\n  host: ' localhost '\n  port: '9000'\n"
        "  cors_origins: ['http://a.example/']\n  allowed_hosts: [' a.example ']\n"
    )

    result = get_deployment_config(str(path))

    assert (result["host"], result["port"]) == ("localhost", 9000)
    assert result["cors_origins"] == ["http://a.example"]
    assert result["allowed_hosts"] == ["a.example"]
