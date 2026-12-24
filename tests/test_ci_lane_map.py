"""The pull-request lane selector and the gate that stands behind it (#957)."""

import json
import re
import subprocess
from pathlib import Path

import pytest

from tools import ci_lanes

ROOT = Path(__file__).resolve().parents[1]
CI = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
RELEASE = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")

PACKAGING = {"distribution", "windows-package", "macos-package"}
OPTIONAL = {"frontend", "docker-build", *PACKAGING}
EVERYTHING = {"full", "install", "e2e", *OPTIONAL}
BACKEND = {"full", "install"}


def chosen(*paths: str, labels=(), event="pull_request", python="3.12") -> set[str]:
    lanes = ci_lanes.select(list(paths), event, set(labels), python)
    assert set(lanes) == EVERYTHING
    return {name for name, on in lanes.items() if on}


@pytest.mark.parametrize(
    ("paths", "expected"),
    [
        (["docs/INSTALL.md", "README.md", "release-notes/v3.5.0.md"], set()),
        (["docs/images/overview.png", "CHANGELOG.md", "CONTRIBUTING.md"], set()),
        (["frontend/src/App.tsx"], {"frontend", "install"}),
        (["frontend/openapi.json"], {"frontend", "install"}),
        (["backend/services/coverage.py"], BACKEND),
        (["src/drone_video_geotagger/cli.py", "scripts/benchmark_metal_presets.py"], BACKEND),
        (["tests/backend/test_config.py"], BACKEND),
        (["docs/examples/pipeline-job-spec.yml"], BACKEND),
        (["backend/routers/export.py"], BACKEND | {"frontend"}),
        (["backend/response_schemas.py"], BACKEND | {"frontend"}),
        (["backend/main.py"], BACKEND | {"frontend"}),
        # The frontend tests and the Docker frontend stage both read this fixture.
        (["tests/contract/fixtures/export_schemas.json"], BACKEND | {"frontend"}),
        (["Dockerfile"], BACKEND | PACKAGING | {"docker-build"}),
        (["packaging/macos/build.sh"], BACKEND | PACKAGING | {"docker-build"}),
        (["run.bat"], BACKEND | PACKAGING | {"docker-build"}),
        (["LICENSE"], BACKEND | PACKAGING | {"docker-build"}),
        (["e2e/journeys.spec.ts"], {"docker-build", "e2e"}),
        (["uv.lock"], EVERYTHING),
        (["pyproject.toml"], EVERYTHING),
        (["frontend/package-lock.json"], EVERYTHING),
        (["e2e/package-lock.json"], EVERYTHING),
        ([".github/workflows/ci.yml"], EVERYTHING),
        (["tools/ci_lanes.py"], EVERYTHING),
        (["config.yaml"], EVERYTHING),
        (["brand-new-folder/thing.py"], EVERYTHING),
        (["docs/new-script.py"], EVERYTHING),
        (["docs/INSTALL.md", "brand-new-file"], EVERYTHING),
        ([], EVERYTHING),
    ],
)
def test_each_kind_of_change_selects_its_lanes(paths, expected) -> None:
    assert chosen(*paths) == expected


@pytest.mark.parametrize("event", ["push", "schedule", "workflow_dispatch", "workflow_call", ""])
def test_anything_but_a_pull_request_selects_everything(event) -> None:
    assert chosen("README.md", event=event) == EVERYTHING


def test_labels_add_lanes() -> None:
    assert chosen("README.md", labels=["run-e2e"]) == {"docker-build", "e2e"}
    assert chosen("README.md", labels=["run-packaging"]) == BACKEND | PACKAGING | {"docker-build"}
    assert chosen("README.md", labels=["documentation"]) == set()


def test_only_one_python_version_runs_the_contract_tests() -> None:
    assert chosen("frontend/src/App.tsx", python="3.11") == {"frontend"}
    assert chosen("backend/services/coverage.py", python="3.11") == BACKEND


def test_every_tracked_file_is_mapped_on_purpose() -> None:
    files = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT, text=True).split("\0")
    assert [f for f in files if f and ci_lanes.lanes_for(f) is None] == []


def test_docs_read_by_tests_are_checked_by_the_docs_lane() -> None:
    # Docs mode runs only the supply-chain script, so every test in it must be in its __main__.
    script = (ROOT / "tests/test_supply_chain_configuration.py").read_text(encoding="utf-8")
    defined = re.findall(r"^def (test_\w+)", script, re.MULTILINE)
    assert sorted(re.findall(r"^    (test_\w+)\(\)", script, re.MULTILINE)) == sorted(defined)
    step = CI.split("- name: Validate locked Python supply chain configuration", 1)[1]
    assert step.lstrip().startswith("run: python tests/test_supply_chain_configuration.py")


def test_changes_come_from_the_merge_commit_with_renames_and_deletions(
    tmp_path, monkeypatch
) -> None:
    def git(*args):
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        subprocess.run(["git", *identity, *args], cwd=tmp_path, check=True, capture_output=True)

    git("init", "-b", "main")
    (tmp_path / "old.py").write_text("x = 1\n" * 20)
    (tmp_path / "gone.py").write_text("y = 2\n")
    git("add", ".")
    git("commit", "-m", "base")
    monkeypatch.chdir(tmp_path)
    with pytest.raises(subprocess.CalledProcessError):
        ci_lanes.changed_paths()  # not a merge commit: fail rather than under-select
    git("checkout", "-b", "topic")
    git("mv", "old.py", "new name.py")
    git("rm", "gone.py")
    git("commit", "-m", "change")
    git("checkout", "main")
    git("merge", "--no-ff", "topic", "-m", "merge")
    assert sorted(ci_lanes.changed_paths()) == ["gone.py", "new name.py", "old.py"]

    output = tmp_path / "output"
    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    monkeypatch.setenv("GITHUB_OUTPUT", str(output))
    monkeypatch.setenv("LABELS", '["run-e2e"]')
    monkeypatch.delenv("PYTHON_VERSION", raising=False)
    assert ci_lanes.main(["select"]) == 0
    assert "docker-build=true\n" in output.read_text()
    assert "e2e=true\n" in output.read_text()


def needs(results: dict[str, str] | None = None, off=(), selector="success") -> dict:
    jobs = {name: {"result": "success", "outputs": {}} for name in ["test", *OPTIONAL]}
    for name, result in (results or {}).items():
        jobs[name]["result"] = result
    outputs = {name: "false" if name in off else "true" for name in OPTIONAL}
    jobs["changes"] = {"result": selector, "outputs": outputs if selector == "success" else {}}
    return jobs


@pytest.mark.parametrize(
    ("state", "ok"),
    [
        (needs(), True),
        (needs({"frontend": "skipped"}, off=["frontend"]), True),
        (needs({"frontend": "skipped"}), False),
        (needs({"test": "skipped"}), False),
        (needs({"test": "failure"}), False),
        (needs({"macos-package": "failure"}, off=["macos-package"]), False),
        (needs({"docker-build": "cancelled"}, off=["docker-build"]), False),
        (needs(selector="failure"), False),
        (needs(selector="skipped"), False),
        (needs({"frontend": "skipped"}, selector="failure"), False),
        # A selector that succeeds without saying "false" has not excused anything.
        ({**needs({"frontend": "skipped"}), "changes": {"result": "success"}}, False),
        ({}, False),
    ],
)
def test_the_gate_passes_only_for_success_or_an_unselected_skip(state, ok, monkeypatch) -> None:
    monkeypatch.setenv("NEEDS", json.dumps(state))
    assert ci_lanes.main(["gate"]) == (0 if ok else 1)


def jobs_in(workflow: str) -> dict[str, str]:
    parts = re.split(r"^  ([\w-]+):\n", workflow.split("\njobs:\n", 1)[1], flags=re.MULTILINE)
    return dict(zip(parts[1::2], parts[2::2], strict=True))


def test_every_job_that_runs_steps_has_a_timeout() -> None:
    for name, body in [*jobs_in(CI).items(), *jobs_in(RELEASE).items()]:
        if "\n    uses: " not in f"\n{body}":
            assert re.search(r"^    timeout-minutes: \d+$", body, re.MULTILINE), name


def test_the_gate_needs_every_normal_job() -> None:
    jobs = jobs_in(CI)
    hardware = {
        "metal-preset-benchmark",
        "heldout-parity-metal",
        "heldout-parity-cuda",
        "metal-release-gate",
    }
    gate = jobs["ci-gate"]
    listed = re.search(r"^    needs: \[([^]]+)\]$", gate, re.MULTILINE).group(1).split(", ")
    assert set(listed) == jobs.keys() - hardware - {"ci-gate"} == {"changes", "test", *OPTIONAL}
    assert "\n    if: ${{ always() }}\n" in gate
    assert "NEEDS: ${{ toJSON(needs) }}" in gate
    assert "python3 tools/ci_lanes.py gate" in gate


def test_optional_jobs_run_unless_the_selector_said_no() -> None:
    jobs = jobs_in(CI)
    for name in OPTIONAL:
        condition = f"    if: ${{{{ !cancelled() && needs.changes.outputs.{name} != 'false' }}}}\n"
        assert condition in jobs[name], name
        assert "    needs: changes\n" in jobs[name], name
        assert f"      {name}: ${{{{ steps.lanes.outputs.{name} }}}}\n" in jobs["changes"], name


def test_the_python_checks_always_report() -> None:
    # A skipped matrix job never reports "test (3.11)", and a job with `needs` is skipped
    # when the needed job fails. So `test` has neither and selects for itself.
    body = jobs_in(CI)["test"]
    assert not re.search(r"^    (if|needs):", body, re.MULTILINE)
    assert "run: python3 tools/ci_lanes.py select" in body
    # Step conditions lean towards running when an output is missing.
    assert not re.search(r"steps\.lanes\.outputs\.\w+ == 'true'", body)


def test_pull_request_text_reaches_the_selector_only_through_env() -> None:
    assert CI.count("LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}") == 2
    assert CI.count("run: python3 tools/ci_lanes.py select") == 2
