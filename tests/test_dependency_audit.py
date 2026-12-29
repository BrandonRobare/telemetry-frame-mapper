"""Policy checks for the Python runtime and all-group audits."""

import subprocess
import sys
from datetime import UTC, datetime
from unittest.mock import Mock

import pytest

from tools import audit_dependencies as audit

pytestmark = pytest.mark.unit


@pytest.fixture
def pr(monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    monkeypatch.setenv("GITHUB_REF", "refs/pull/42/merge")
    clock = Mock()
    clock.now.return_value = datetime(2027, 1, 16, 23, 59, 59, tzinfo=UTC)
    monkeypatch.setattr(audit, "datetime", clock)
    return clock


@pytest.fixture
def release(pr, monkeypatch):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "push")
    monkeypatch.setenv("GITHUB_REF", "refs/tags/v4.0.0")


@pytest.mark.parametrize("context", ["pr", "release"])
@pytest.mark.parametrize("runtime", [True, False])
def test_only_pillow_advisory_is_allowed(
    pr, tmp_path, monkeypatch, capsys, request, runtime, context
):
    request.getfixturevalue(context)
    run = Mock()
    monkeypatch.setattr(audit.subprocess, "run", run)
    if runtime:
        path = tmp_path / "runtime.txt"
        path.write_text("pillow==13.0.0 \\\n    --hash=sha256:abc\n", encoding="utf-8")
        audit.main(["--runtime", str(path)])
    else:
        export = Mock(return_value="pillow==13.0.0\nnumpy==2.4.6\n")
        monkeypatch.setattr(audit.subprocess, "check_output", export)
        audit.main([])
    run.assert_called_once()
    command = run.call_args.args[0]
    assert command[:3] == [sys.executable, "-m", "pip_audit"]
    assert command[3:-4] == ([] if runtime else ["--strict", "--no-deps", "--disable-pip"])
    assert command[-4] == "-r"
    if runtime:
        assert command[-3] == str(path)
    assert command[-2:] == ["--ignore-vuln", "CVE-2026-137940"]
    assert run.call_args.kwargs["check"] is True
    assert "2027-01-17" in capsys.readouterr().out
    pr.now.assert_called_with(UTC)


@pytest.mark.parametrize(
    "key, value",
    [
        ("GITHUB_EVENT_NAME", "push"),
        ("GITHUB_EVENT_NAME", "schedule"),
        ("GITHUB_EVENT_NAME", "workflow_dispatch"),
        ("GITHUB_EVENT_NAME", "workflow_call"),
        ("GITHUB_EVENT_NAME", "pull_request_target"),
        ("GITHUB_REF", "refs/tags/v4.0.0"),
        ("GITHUB_ACTIONS", "false"),
    ],
)
def test_other_contexts_are_strict(pr, tmp_path, monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    check_strict(tmp_path, monkeypatch, "pillow==13.0.0")


@pytest.mark.parametrize(
    "key, value",
    [
        ("GITHUB_REF", "refs/heads/main"),
        ("GITHUB_REF", "refs/heads/v4.0.0"),
        ("GITHUB_REF", "refs/tags/v4.0.1"),
        ("GITHUB_REF", "refs/tags/v3.5.0"),
        ("GITHUB_REF", "refs/tags/v4.0.0-rc1"),
        ("GITHUB_EVENT_NAME", "workflow_dispatch"),
        ("GITHUB_ACTIONS", "false"),
    ],
)
def test_only_the_v4_0_0_tag_push_is_excepted(release, tmp_path, monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    check_strict(tmp_path, monkeypatch, "pillow==13.0.0")


@pytest.mark.parametrize("context", ["pr", "release"])
def test_expiry_at_midnight_utc(pr, tmp_path, monkeypatch, request, context):
    request.getfixturevalue(context)
    pr.now.return_value = datetime(2027, 1, 17, tzinfo=UTC)
    check_strict(tmp_path, monkeypatch, "pillow==13.0.0")


@pytest.mark.parametrize("requirement", ["pillow==13.0.1", "pillow==12.0.0", "numpy==2.4.6"])
@pytest.mark.parametrize("context", ["pr", "release"])
def test_exception_requires_exact_pin(pr, tmp_path, monkeypatch, request, requirement, context):
    request.getfixturevalue(context)
    check_strict(tmp_path, monkeypatch, requirement)


def check_strict(tmp_path, monkeypatch, requirement):
    path = tmp_path / "runtime.txt"
    path.write_text(requirement + "\n", encoding="utf-8")
    run = Mock(side_effect=subprocess.CalledProcessError(1, "pip-audit"))
    monkeypatch.setattr(audit.subprocess, "run", run)
    with pytest.raises(subprocess.CalledProcessError):
        audit.main(["--runtime", str(path)])
    run.assert_called_once_with([sys.executable, "-m", "pip_audit", "-r", str(path)], check=True)
