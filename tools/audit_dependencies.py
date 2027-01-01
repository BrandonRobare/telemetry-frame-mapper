"""Audit a runtime export or all locked groups and platforms."""

import argparse
import os
import re
import subprocess
import sys
import tempfile
from datetime import UTC, date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PILLOW_EXPIRY = date(2027, 1, 17)
PILLOW_ADVISORY = "CVE-2026-137940"


def requirement_batches(export: str) -> list[dict[str, str]]:
    # pip-audit rejects two versions of a name in one file. Keep all uv variants,
    # stripping markers so Windows/Metal/other-Python dependencies are also audited.
    batches: list[dict[str, str]] = [{}]
    for line in export.splitlines():
        requirement = line.split(";", 1)[0].strip()
        if not requirement or requirement.startswith("#"):
            continue
        if not re.fullmatch(r"[\w.-]+==[\w.+!-]+", requirement):
            raise ValueError(f"Cannot audit an unpinned registry requirement: {requirement}")
        name = requirement.split("==", 1)[0]
        for batch in batches:
            if name not in batch or batch[name] == requirement:
                batch[name] = requirement
                break
        else:
            batches.append({name: requirement})
    if not batches[0]:
        raise ValueError("The dependency export was empty")
    return batches


def audit_requirements(requirements: Path, *options: str) -> None:
    command = [sys.executable, "-m", "pip_audit", *options, "-r", str(requirements)]
    # Remove after python-pillow/Pillow#10641 ships. No ImageMath operations in this app.
    if (
        os.getenv("GITHUB_ACTIONS") == "true"
        and re.fullmatch(
            r"pull_request refs/pull/\d+/merge|push refs/tags/v4\.5\.0",
            f"{os.getenv('GITHUB_EVENT_NAME')} {os.getenv('GITHUB_REF')}",
        )
        and datetime.now(UTC).date() < PILLOW_EXPIRY
        and re.search(r"^pillow==13\.0\.0(?: \\)?$", requirements.read_text("utf-8"), re.M)
    ):
        print(
            f"::warning::Audit allows {PILLOW_ADVISORY} for Pillow 13.0.0 "
            f"until {PILLOW_EXPIRY} 00:00 UTC, on pull requests and the v4.5.0 tag only.",
            flush=True,
        )
        command.extend(["--ignore-vuln", PILLOW_ADVISORY])
    subprocess.run(command, check=True)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, help="Audit the specified uv runtime export")
    args = parser.parse_args(argv)
    if args.runtime:
        audit_requirements(args.runtime)
        return

    export = subprocess.check_output(
        [
            "uv",
            "export",
            "--frozen",
            "--all-groups",
            "--no-emit-project",
            "--no-hashes",
            "--no-annotate",
            "--format",
            "requirements-txt",
        ],
        cwd=ROOT,
        text=True,
    )
    with tempfile.TemporaryDirectory(prefix="tfm-dependency-audit-") as directory:
        for index, batch in enumerate(requirement_batches(export)):
            requirements = Path(directory) / f"requirements-{index}.txt"
            requirements.write_text("\n".join(batch.values()) + "\n", encoding="utf-8")
            audit_requirements(requirements, "--strict", "--no-deps", "--disable-pip")


if __name__ == "__main__":
    main()
