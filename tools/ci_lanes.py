"""Choose the CI jobs a pull request needs, and check they all ran.

``select`` writes one ``name=true|false`` line per lane to ``$GITHUB_OUTPUT``. Anything it
does not recognise selects everything. ``gate`` reads ``toJSON(needs)`` from ``$NEEDS`` and
fails unless every job succeeded or was skipped because ``select`` said ``false``.
"""

import json
import os
import subprocess
import sys

PACKAGING = {"docker-build", "distribution", "windows-package", "macos-package"}
LANES = ("full", "frontend", "docker-build", "distribution", "windows-package",
         "macos-package", "e2e")  # fmt: skip
ALL = frozenset(LANES)


def lanes_for(path: str) -> frozenset[str] | None:
    """Return the lanes one changed path needs, or None for a path nobody has mapped."""
    name = path.rsplit("/", 1)[-1]
    if (
        path.startswith((".github/", "tools/", "data/", "exports/", "imports/", "processed/"))
        or name in {"uv.lock", "package-lock.json"}
        or path in {
            "pyproject.toml", "config.yaml", ".gitignore", "report.html",
            "docs/audit/create-milestones.sh",
            "docs/benchmarks/evidence/metal-quick-preset-aukerman.json",
        }
    ):
        return ALL
    if path.startswith("packaging/") or path in {
        "Dockerfile", ".dockerignore", "alembic.ini", "LICENSE",
        "run.sh", "run.bat", "dev.sh", "dev.bat",
    }:  # fmt: skip
        return frozenset({"full", *PACKAGING})
    if path.startswith("e2e/"):
        return frozenset({"docker-build", "e2e"})
    # Tests read some of these; the supply-chain script, which every run executes, covers them.
    if path in {"README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md"} or (
        path.startswith(("docs/", "release-notes/"))
        and path.endswith((".md", ".png", ".jpg", ".svg"))
    ):
        return frozenset()
    if path.startswith("frontend/"):
        return frozenset({"frontend"})
    if path.startswith(
        ("backend/routers/", "backend/response_schemas.py", "backend/main.py",
         "tests/contract/fixtures/")
    ):  # fmt: skip
        return frozenset({"full", "frontend"})
    # docs/examples holds job specs that the CLI tests load.
    if path.startswith(("backend/", "src/", "scripts/", "tests/", "docs/examples/")):
        return frozenset({"full"})
    return None


def select(paths: list[str], event: str, labels: set[str], python: str) -> dict[str, bool]:
    wanted: set[str] = set()
    if event != "pull_request" or not paths:
        wanted |= ALL
    for path in paths:
        lanes = lanes_for(path)
        wanted |= ALL if lanes is None else lanes
    if "run-packaging" in labels:
        wanted |= {"full", *PACKAGING}
    if "run-e2e" in labels:
        wanted |= {"docker-build", "e2e"}
    result = {lane: lane in wanted for lane in LANES}
    # A frontend-only change still needs the Python contract tests, on one version.
    result["install"] = result["full"] or (result["frontend"] and python != "3.11")
    return result


def changed_paths() -> list[str]:
    """Diff the pull request's merge commit against its base. Renames list both paths."""
    # Without a second parent, HEAD^1 would cover only the last commit of the branch.
    subprocess.run(["git", "rev-parse", "--verify", "-q", "HEAD^2"], check=True)
    command = ["git", "diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD"]
    return [path for path in subprocess.check_output(command, text=True).split("\0") if path]


def unfinished(needs: dict) -> list[str]:
    selector = needs.get("changes", {})
    if selector.get("result") != "success":
        return [f"changes: {selector.get('result', 'missing')}"]
    outputs = selector.get("outputs", {})
    return [
        f"{job}: {state['result']}"
        for job, state in needs.items()
        if state["result"] != "success"
        and not (state["result"] == "skipped" and outputs.get(job) == "false")
    ]


def main(argv: list[str]) -> int:
    if argv == ["gate"]:
        needs = json.loads(os.environ["NEEDS"])
        problems = unfinished(needs)
        for job, state in needs.items():
            print(f"{job}: {state['result']}")
        for problem in problems:
            print(f"::error::{problem}")
        return int(bool(problems))
    if argv != ["select"]:
        raise SystemExit("usage: ci_lanes.py select|gate")
    event = os.environ["GITHUB_EVENT_NAME"]
    paths = changed_paths() if event == "pull_request" else []
    labels = set(json.loads(os.getenv("LABELS") or "null") or [])
    lanes = select(paths, event, labels, os.getenv("PYTHON_VERSION", ""))
    output = "".join(f"{lane}={str(on).lower()}\n" for lane, on in lanes.items())
    print(output, end="")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
        stream.write(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
