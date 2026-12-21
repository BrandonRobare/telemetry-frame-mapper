"""Coverage contracts for the complete application and for pull requests."""

import json
import subprocess
from pathlib import Path

import pytest

from tools import coverage_gate as gate

pytestmark = [pytest.mark.contract, pytest.mark.area_platform_ops]


def test_every_source_in_the_checkout_has_an_owner():
    from tests.classification import AREA_FILES

    for language, floors in gate.BASELINES.items():
        areas = {gate.area(path) for path in gate.sources(language)}
        assert areas == floors.keys()
        assert areas <= AREA_FILES.keys()


def test_counts_untouched_modules_and_deduplicates_statement_lines(tmp_path):
    report = {
        "statementMap": {str(i): {"start": {"line": line}} for i, line in enumerate([3, 3, 5])},
        "s": {"0": 0, "1": 1, "2": 0},
        "b": {"0": [1, 0]},
    }
    path = tmp_path / "coverage-final.json"
    path.write_text(
        json.dumps(
            {
                str(Path.cwd() / "frontend/src/App.tsx"): report,
                str(Path.cwd() / "frontend/src/main.tsx"): {
                    **report,
                    "s": dict.fromkeys(report["s"], 0),
                },
            }
        )
    )
    data = gate.read_report("frontend", tmp_path)
    assert data["frontend/src/App.tsx"] == gate.File({3, 5}, {3}, 1, 2)
    assert data["frontend/src/main.tsx"].hits == set()
    path.write_text(json.dumps({"unused.ts": {"statementMap": {}}}))
    with pytest.raises(ValueError, match="Empty V8"):
        gate.read_report("frontend", tmp_path)


def test_missing_branch_data_is_an_error(tmp_path):
    (tmp_path / "coverage.json").write_text('{"meta":{"branch_coverage":false},"files":{}}')
    with pytest.raises(ValueError, match="branch"):
        gate.read_report("python", tmp_path)


@pytest.mark.parametrize(
    ("language", "start", "expected"),
    [
        ("python", (80, 74), (82, 75)),
        ("python", (91, 82), (91, 82)),
        ("frontend", (69, 48), (70, 48)),
    ],
)
def test_ratchet_respects_targets_and_existing_higher_floors(language, start, expected):
    assert gate.floors(language, start, gate.BASELINE_MINOR) == start
    assert gate.floors(language, start, gate.BASELINE_MINOR + 1) == expected


def test_changed_lines_include_additions_and_exclude_deletions(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)

    def git(*args):
        return subprocess.check_output(["git", *args], text=True).strip()

    git("init", "--quiet")
    path = Path("demo file.ts")
    path.write_text("one\ntwo\nthree\n")
    git("add", ".")
    git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-qm", "base")
    base = git("rev-parse", "HEAD")
    path.write_text("one\nthree\n// note\nfour\n")
    Path("new.ts").write_text("one\ntwo\n")
    git("add", ".")
    git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-qm", "current")
    assert gate.changed_lines(base, {str(path), "new.ts"}) == {
        str(path): {3, 4},
        "new.ts": {1, 2},
    }


@pytest.mark.parametrize(
    ("missed", "branches", "failed"),
    [
        ({1}, 79, False),  # Exactly 80% of the five changed statements.
        ({1, 2}, 79, True),  # Total lines above the floor, diff below it.
        ({9, 10, 11, 12, 13, 14, 15, 16, 17}, 79, True),  # Area below its 92% line floor.
        (set(), 78, True),  # Area below its branch floor.
    ],
)
def test_regression_fails_in_the_affected_area(missed, branches, failed):
    paths = gate.sources("python")
    lines = set(range(1, 101))
    data = {path: gate.File(lines, lines, 100, 100) for path in paths}
    target = "backend/services/coverage.py"
    # Make the changed file the only contributor to its area.
    for path in paths:
        if gate.area(path) == "coverage-planning":
            data[path] = gate.File(set(), set(), 0, 0)
    data[target] = gate.File(lines, lines - missed, branches, 100)
    changes = {target: {1, 2, 3, 4, 5, 101}}  # Line 101 is a comment.
    summary, rejected = gate.report("python", data, changes, gate.BASELINE_MINOR)
    assert rejected is failed
    errors = [line for line in summary.splitlines() if "FAIL" in line]
    assert len(errors) == int(failed)
    if errors:
        assert errors[0].startswith("| coverage-planning |")


def test_cli_writes_failing_summary_for_a_missing_branch(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("sys.argv", ["coverage_gate.py", "python"])
    monkeypatch.setenv("GITHUB_EVENT_NAME", "schedule")
    monkeypatch.delenv("COVERAGE_BASE", raising=False)
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "job.md"))
    path = "backend/main.py"
    monkeypatch.setattr(gate, "sources", lambda language: {path})
    monkeypatch.setitem(gate.BASELINES, "python", {"platform-ops": (90, 75)})
    Path("pyproject.toml").write_text('[project]\nversion = "3.3.0"\n')
    output = Path("coverage/python")
    output.mkdir(parents=True)
    row = {
        "executed_lines": [1, 2],
        "missing_lines": [],
        "excluded_lines": [2],
        "summary": {"covered_branches": 1, "num_branches": 2},
    }
    (output / "coverage.json").write_text(
        json.dumps(
            {
                "meta": {"branch_coverage": True},
                "files": {path: row},
            }
        )
    )
    assert gate.main() == 1
    summary = (output / "summary.md").read_text()
    assert Path("job.md").read_text() == summary
    assert "1/1 (100.00%)" in summary and "1/2 (50.00%)" in summary and "FAIL" in summary

    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    with pytest.raises(ValueError, match="COVERAGE_BASE"):
        gate.main()
    monkeypatch.setattr(gate, "sources", lambda language: {path, "backend/other.py"})
    with pytest.raises(ValueError, match="other.py"):
        gate.main()


def test_missing_areas_bad_paths_and_undefined_comparisons_are_rejected():
    with pytest.raises(ValueError, match="missing"):
        gate.report("frontend", {}, {}, 3)
    with pytest.raises(ValueError, match="Unmapped"):
        gate.area("frontend/src/features/new-component/view.tsx")
    with pytest.raises(ValueError, match="commit SHA"):
        gate.changed_lines("HEAD", set())


def test_unimported_module_counts_against_its_area_and_the_diff(monkeypatch):
    monkeypatch.setitem(gate.BASELINES, "frontend", {"export-share": (50, 50)})
    files = {
        "frontend/src/features/export/ExportTab.tsx": gate.File({1}, {1}, 2, 2),
        "frontend/src/features/share/New.ts": gate.File({2}, set(), 0, 2),
    }
    summary, failed = gate.report("frontend", files, {"frontend/src/features/share/New.ts": {2}}, 3)
    assert failed
    assert "1/2 (50.00%)" in summary and "0/1 (0.00%)" in summary
    assert "Full tree (2 files)" in summary
    with pytest.raises(ValueError, match="Incomplete"):
        gate.report(
            "frontend", {"frontend/src/features/export/foo.ts": gate.File({1}, {1}, 0, 0)}, {}, 3
        )
