"""Report full-tree area floors and changed executable lines from either CI test job."""

import argparse
import json
import os
import re
import subprocess
import tomllib
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

# Integer floors for the first minor release with coverage. See docs/audit/TEST-STRATEGY.md.
BASELINE_MINOR = 3
BASELINES = {
    "python": {
        "geotag-cli": (94, 84),
        "ingest-import": (91, 83),
        "flight-log-gps": (94, 88),
        "coverage-planning": (92, 79),
        "reconstruction-splat": (82, 69),
        "export-share": (85, 72),
        "platform-ops": (91, 77),
        "db-migrations": (93, 69),
        "packaging-release": (97, 88),
    },
    "frontend": {
        "ingest-import": (62, 54),
        "flight-log-gps": (85, 71),
        "coverage-planning": (76, 69),
        "reconstruction-splat": (44, 44),
        "export-share": (85, 66),
        "platform-ops": (69, 60),
        "frontend-shared": (75, 69),
    },
}

# Routers and services sharing a basename belong to the same area.
BACKEND = {
    "ingest-import": """ingest ingest_orchestrator upload_reader auto_import quality
        duplicate_detection preflight_quality session_bundle session_merge
        uploads sessions session_list images""",
    "flight-log-gps": "flight_log_sync dji_log_parser flight_log flight_entries srt",
    "coverage-planning": """coverage mission_planner geometry terrain slope_overlay plans
        target_areas footprints tiles""",
    "reconstruction-splat": """reconstruction colmap_capabilities colmap_io splat_cleanup
        splat_trainer splat_transform job_queue remote_worker georeferencing_solve colmap_process
        georeferencing_workflows semantic_labels semantic_segmenter accelerator ply_io
        camera_calibration cesium_tiles artifact_cleanup jobs comparisons georeferencing
        measurements annotations errors surface_heights""",
    "export-share": """export share_links share_bundle survey_report webodm webodm_package
        cesium_ion gis_project_files reproducibility_manifest quality_report geometry_exports""",
    "platform-ops": """system settings storage metrics projects defects session_log
        storage_lifecycle storage_summary_cache artifact_backup artifact_backup_schedule
        pin_lock delete_guard _errors __init__""",
}
FEATURES = {
    "ingest-import": "import sessions review tesla",
    "flight-log-gps": "gps-sync session-log",
    "coverage-planning": "map plan compare mobile",
    "reconstruction-splat": "reconstruct splat jobs",
    "export-share": "export share",
    "platform-ops": "settings storage overview checklist",
}


def area(path: str) -> str:
    if path.startswith("src/"):
        return "geotag-cli"
    if path.startswith("packaging/"):
        return "packaging-release"
    if path.startswith("backend/db/"):
        return "db-migrations"
    if path.startswith(
        (
            "scripts/",
            "backend/routers/reconstruction/",
            "backend/services/reconstruction/",
            "backend/services/splat_backends/",
            "backend/services/tesla/",
            "backend/routers/tesla.py",
        )
    ):
        return "reconstruction-splat"
    if path == "backend/core/csv_safe.py" or path.endswith("_export.py"):
        return "export-share"
    if path.startswith(("backend/core/", "tools/")) or Path(path).parent == Path("backend"):
        return "platform-ops"
    if path.startswith(("frontend/src/shared/", "frontend/src/types/")):
        return "frontend-shared"
    if Path(path).parent == Path("frontend/src"):
        return "platform-ops"
    if path.startswith("frontend/src/features/"):
        key, mapping = path.split("/")[3], FEATURES
    else:
        key, mapping = Path(path).stem, BACKEND
    for name, entries in mapping.items():
        if key in entries.split():
            return name
    raise ValueError(f"Unmapped coverage source: {path}")


def sources(language: str) -> set[str]:
    # An independent inventory catches incomplete runs, glob mistakes and new source files.
    files = subprocess.check_output(["git", "ls-files", "-z"], text=True).split("\0")
    if language == "python":
        return {
            f
            for f in files
            if f.endswith(".py")
            and f.startswith(("src/", "backend/", "scripts/", "tools/", "packaging/"))
        }
    return {
        f
        for f in files
        if f.startswith("frontend/src/")
        and f.endswith((".ts", ".tsx"))
        and not f.startswith("frontend/src/test/")
        and not f.endswith((".test.ts", ".test.tsx", ".d.ts", "/types/api.generated.ts"))
    }


@dataclass
class File:
    lines: set[int]
    hits: set[int]
    covered_branches: int
    branches: int


def read_report(language: str, directory: Path) -> dict[str, File]:
    if language == "python":
        data = json.loads((directory / "coverage.json").read_text(encoding="utf-8"))
        if not data["meta"]["branch_coverage"]:
            raise ValueError("Run pytest with --cov-branch")
        return {
            path: File(
                set(f["executed_lines"] + f["missing_lines"]) - set(f["excluded_lines"]),
                set(f["executed_lines"]) - set(f["excluded_lines"]),
                f["summary"]["covered_branches"],
                f["summary"]["num_branches"],
            )
            for path, f in data["files"].items()
        }
    data = json.loads((directory / "coverage-final.json").read_text(encoding="utf-8"))
    result = {}
    for path, f in data.items():
        # Istanbul counts a line once, using the maximum hit count of its statements.
        statements = {i: item["start"]["line"] for i, item in f["statementMap"].items()}
        if not statements:
            raise ValueError(f"Empty V8 statement map for {path}. Check raw imports.")
        hits = {statements[i] for i, count in f["s"].items() if count}
        branches = [count for counts in f["b"].values() for count in counts]
        key = Path(path).relative_to(Path.cwd()).as_posix()
        result[key] = File(
            set(statements.values()), hits, sum(c > 0 for c in branches), len(branches)
        )
    return result


def changed_lines(base: str, paths: set[str]) -> dict[str, set[int]]:
    """Find added line ranges on the PR merge checkout. Treat renames as additions."""
    if not re.fullmatch("[0-9a-f]{7,40}", base):
        raise ValueError("COVERAGE_BASE must be a commit SHA")
    cmd = ["git", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"]
    files = subprocess.check_output(
        [*cmd, "--name-only", "-z", "--diff-filter=ACMR", base, "HEAD"], text=True
    ).split("\0")
    changed = {}
    for path in paths.intersection(files):
        diff = subprocess.check_output([*cmd, "-U0", base, "HEAD", "--", path], text=True)
        additions = set()
        for start, count in re.findall(r"^@@ -[0-9,]+ \+(\d+)(?:,(\d+))? @@", diff, re.M):
            additions.update(range(int(start), int(start) + int(count or "1")))
        changed[path] = additions
    return changed


def floors(language: str, initial: tuple[int, int], minor: int) -> tuple[int, int]:
    increase = 2 * max(0, minor - BASELINE_MINOR)
    lines, branches = initial
    target = 85 if language == "python" else 70
    return (
        max(lines, min(target, lines + increase)),
        max(branches, min(75, branches + increase)) if language == "python" else branches,
    )


def metric(covered: int, total: int, floor: int = 0) -> str:
    if not total:
        return "—"
    value = f"{covered}/{total} ({100 * covered / total:.2f}%)"
    return f"{value}, floor {floor}%" if floor else value


def totals(group: dict[str, File]) -> tuple[tuple[int, int], tuple[int, int]]:
    return (
        (sum(len(f.hits) for f in group.values()), sum(len(f.lines) for f in group.values())),
        (sum(f.covered_branches for f in group.values()), sum(f.branches for f in group.values())),
    )


def report(language: str, files: dict[str, File], changes: dict[str, set[int]], minor: int):
    grouped = defaultdict(dict)
    for path, file in files.items():
        grouped[area(path)][path] = file
    if grouped.keys() != BASELINES[language].keys():
        raise ValueError(f"Coverage areas missing or unexpected for {language}")
    rows = [
        f"## {language.title()} coverage",
        "",
        "| Area | Lines | Branches | Changed lines | Result |",
        "| --- | --- | --- | --- | --- |",
    ]
    failed = False
    for name, group in sorted(grouped.items()):
        lines, branches = floors(language, BASELINES[language][name], minor)
        covered_lines, covered_branches = totals(group)
        diff_hits = sum(len(f.hits & changes.get(p, set())) for p, f in group.items())
        diff_total = sum(len(f.lines & changes.get(p, set())) for p, f in group.items())
        metrics = [
            (*covered_lines, lines),
            (*covered_branches, branches),
            (diff_hits, diff_total, 80),
        ]
        passed = all(hits * 100 >= total * floor for hits, total, floor in metrics)
        if not covered_lines[1] or not covered_branches[1]:
            raise ValueError(f"Incomplete coverage data for {name}")
        failed |= not passed
        values = " | ".join(metric(*m) for m in metrics)
        rows.append(f"| {name} | {values} | {'pass' if passed else 'FAIL'} |")
    if language == "python":
        scope = "Backend and CLI"
        comparable = {p: f for p, f in files.items() if p.startswith(("backend/", "src/"))}
    else:
        scope = "Modules with executed lines"
        comparable = {p: f for p, f in files.items() if f.hits}
    for title, group in [("Full tree", files), (scope, comparable)]:
        values = " | ".join(metric(*m) for m in totals(group))
        rows.append(f"| {title} ({len(group)} files) | {values} | — | — |")
    return "\n".join(rows) + "\n", failed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("language", choices=BASELINES)
    language = parser.parse_args().language
    directory = Path("coverage", language)
    files = read_report(language, directory)
    expected = sources(language)
    if expected != files.keys():
        raise ValueError(
            f"Coverage report differs from checkout: {sorted(expected ^ files.keys())}"
        )
    base = os.getenv("COVERAGE_BASE")
    if os.getenv("GITHUB_EVENT_NAME") == "pull_request" and not base:
        raise ValueError("Set COVERAGE_BASE on PRs")
    changes = changed_lines(base, expected) if base else {}
    project = tomllib.loads(Path("pyproject.toml").read_text(encoding="utf-8"))["project"]
    version = project["version"]
    summary, failed = report(language, files, changes, int(version.split(".")[1]))
    (directory / "summary.md").write_text(summary, encoding="utf-8")
    print(summary)
    if path := os.getenv("GITHUB_STEP_SUMMARY"):
        with Path(path).open("a", encoding="utf-8") as stream:
            stream.write(summary)
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
