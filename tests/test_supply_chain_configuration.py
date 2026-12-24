"""Regression checks for immutable Python environments and release actions."""

import json
import re
import runpy
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CI_WORKFLOW = ROOT / ".github/workflows/ci.yml"
RELEASE_WORKFLOW = ROOT / ".github/workflows/release.yml"
DOCKERFILE = ROOT / "Dockerfile"
DEPENDABOT = ROOT / ".github/dependabot.yml"
PYPROJECT = ROOT / "pyproject.toml"
PACKAGE_INIT = ROOT / "src/drone_video_geotagger/__init__.py"
BACKEND_MAIN = ROOT / "backend/main.py"
FRONTEND_PACKAGE = ROOT / "frontend/package.json"
FRONTEND_LOCK = ROOT / "frontend/package-lock.json"
WINDOWS_INSTALLER = ROOT / "packaging/windows/telemetry-frame-mapper.iss"
UV_LOCK = ROOT / "uv.lock"
CHANGELOG = ROOT / "CHANGELOG.md"
CONTRIBUTING = ROOT / "CONTRIBUTING.md"
RELEASE_VERSION = "3.5.0"
RELEASE_NOTES = ROOT / f"release-notes/v{RELEASE_VERSION}.md"
V3_RELEASE_NOTES = ROOT / "release-notes/v3.0.0.md"
MACOS_BUNDLE_DOC = ROOT / "docs/MACOS-BUNDLE.md"
INSTALL_DOC = ROOT / "docs/INSTALL.md"
SPLAT_TRANSFORM_PACKAGE = ROOT / "tools/splat-transform/package.json"
SPLAT_TRANSFORM_LOCK = ROOT / "tools/splat-transform/package-lock.json"
SPLAT_TRANSFORM_SERVICE = ROOT / "backend/services/splat_transform.py"


def _match_version(pattern: str, text: str) -> str:
    match = re.search(pattern, text, flags=re.MULTILINE)
    assert match is not None
    return match.group(1)


def test_release_version_declarations_agree() -> None:
    pyproject = tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))
    package_init = PACKAGE_INIT.read_text(encoding="utf-8")
    backend_main = BACKEND_MAIN.read_text(encoding="utf-8")
    frontend_package = json.loads(FRONTEND_PACKAGE.read_text(encoding="utf-8"))
    frontend_lock = json.loads(FRONTEND_LOCK.read_text(encoding="utf-8"))
    windows_installer = WINDOWS_INSTALLER.read_text(encoding="utf-8")
    uv_lock = tomllib.loads(UV_LOCK.read_text(encoding="utf-8"))
    changelog = CHANGELOG.read_text(encoding="utf-8")
    release_notes = RELEASE_NOTES.read_text(encoding="utf-8")
    locked_project = next(
        package for package in uv_lock["package"] if package["name"] == pyproject["project"]["name"]
    )

    declarations = {
        "pyproject.toml": pyproject["project"]["version"],
        "src/drone_video_geotagger/__init__.py": _match_version(
            r'^__version__ = "([^"]+)"$', package_init
        ),
        "backend/main.py": _match_version(
            r'FastAPI\([^\n]+version="([^"]+)"', backend_main
        ),
        "frontend/package.json": frontend_package["version"],
        "frontend/package-lock.json root": frontend_lock["version"],
        "frontend/package-lock.json package": frontend_lock["packages"][""]["version"],
        "packaging/windows/telemetry-frame-mapper.iss": _match_version(
            r'^#define AppVersion "([^"]+)"$', windows_installer
        ),
        "uv.lock": locked_project["version"],
        "CHANGELOG.md": _match_version(r"^## \[([^]]+)\]", changelog),
        # Keyed off the constant so a future bump cannot leave this label naming
        # the previous release's file while reading the current one.
        f"release-notes/{RELEASE_NOTES.name}": _match_version(
            r"^# Telemetry Frame Mapper v([^\s]+)$", release_notes
        ),
    }

    assert declarations == dict.fromkeys(declarations, RELEASE_VERSION)


def test_ci_uses_locked_uv_environment_and_audits_runtime_groups() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    pyproject = PYPROJECT.read_text(encoding="utf-8")

    assert "uv lock --check" in ci
    assert "python tests/test_supply_chain_configuration.py" in ci
    assert (
        "uv sync --frozen --group backend --group reconstruction --group dev --group audit"
        in ci
    )
    assert (
        "uv export --frozen --no-dev --no-emit-project "
        "--group backend --group reconstruction"
    ) in ci
    assert "python tools/audit_dependencies.py --runtime /tmp/runtime-requirements.txt" in ci
    assert "--ignore-vuln" not in ci
    assert not re.search(r"^\s*pip install\b", ci, flags=re.MULTILINE)
    assert '"pip-audit==2.10.1"' in pyproject


def test_an_advisory_cannot_hide_test_results() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    for job, last_test_step in (
        ("test", "Check Python coverage by area"),
        ("frontend", "Test with V8 coverage"),
        ("macos-package", "Run full Python suite"),
    ):
        body = re.split(r"\n  [\w-]+:\n", ci.split(f"\n  {job}:\n", 1)[1], maxsplit=1)[0]
        assert body.index("- name: Audit ") > body.index(f"- name: {last_test_step}\n"), job
    assert "fail-fast: false" in ci


def test_measure_coverage_on_pull_requests_and_nightly() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    assert re.search(r"^  schedule:\n    - cron:", ci, re.MULTILINE)
    assert "  pull_request:" in ci
    python, rest = ci.split("\n  frontend:", 1)
    frontend = rest.split("\n  docker-build:", 1)[0]
    assert "--cov-branch" in python
    assert "npm run test:coverage" in frontend
    for job, area in ((python, "python"), (frontend, "frontend")):
        assert "fetch-depth: 0" in job
        assert "COVERAGE_BASE: ${{ github.event.pull_request.base.sha }}" in job
        assert f"python3 tools/coverage_gate.py {area}" in job
        assert f"path: coverage/{area}" in job
        assert "actions/upload-artifact@" in job
        assert "continue-on-error" not in job


def test_msplat_group_is_platform_pinned_locked_and_gated() -> None:
    project = tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))
    lock = tomllib.loads(UV_LOCK.read_text(encoding="utf-8"))
    dependency = project["dependency-groups"]["splat-metal"]
    assert len(dependency) == 1
    assert dependency[0].startswith("msplat==1.1.4;")
    for marker in (
        "sys_platform == 'darwin'",
        "platform_machine == 'arm64'",
        "python_version >= '3.12'",
        "python_version < '3.14'",
    ):
        assert marker in dependency[0]

    msplat = next(package for package in lock["package"] if package["name"] == "msplat")
    assert msplat["version"] == "1.1.4"
    assert "sdist" not in msplat
    wheel_names = {Path(wheel["url"]).name for wheel in msplat["wheels"]}
    assert wheel_names == {
        "msplat-1.1.4-cp312-cp312-macosx_14_0_arm64.whl",
        "msplat-1.1.4-cp313-cp313-macosx_14_0_arm64.whl",
    }

    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    assert ci.count("--group splat-metal") == 5
    assert "heldout-parity-metal" in ci
    assert "metal-preset-benchmark" in ci
    assert "metal-release-gate" in ci
    assert "runs-on: [self-hosted, macOS, ARM64, metal-m5]" in ci
    assert "4e8031630f4193494c79b1c1d3524108826d1ba9" in ci
    assert "--FeatureExtraction.max_image_size 1200" in ci
    assert "--SiftExtraction.max_num_features 2048" in ci
    assert "--SpatialMatching.max_num_neighbors 8" in ci
    assert "len(model.images) >= 70" in ci
    for path in (MACOS_BUNDLE_DOC, INSTALL_DOC):
        text = path.read_text(encoding="utf-8")
        assert "--group splat-metal" in text
        assert "macOS 14" in text
    notes = V3_RELEASE_NOTES.read_text(encoding="utf-8")
    assert "msplat==1.1.4" in notes
    assert "single-maintainer" in notes
    assert "colmap_only" in notes


def test_ci_audits_all_locked_groups_and_platforms_and_both_npm_lockfiles() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    audit = re.search(
        r"      - name: Audit every locked Python dependency group and platform\n"
        r"(?P<body>.*?)(?=      - name:|\Z)",
        ci,
        flags=re.DOTALL,
    )
    assert audit is not None
    body = audit.group("body")
    assert "uv run --frozen --no-sync python tools/audit_dependencies.py" in body
    script = (ROOT / "tools/audit_dependencies.py").read_text(encoding="utf-8")
    for flag in ("--frozen", "--all-groups", "--no-emit-project", "--no-hashes", "--no-annotate"):
        assert f'"{flag}"' in script
    for flag in ("--strict", "--no-deps", "--disable-pip"):
        assert f'"{flag}"' in script
    assert "check=True" in script
    assert "continue-on-error" not in body
    assert "--ignore-vuln" not in body
    assert "if: matrix.python-version == '3.12'" in body
    for directory in ("frontend", "tools/splat-transform"):
        assert re.search(
            rf"working-directory: {re.escape(directory)}\n"
            r"        run: npm audit (?:--package-lock-only )?--audit-level=moderate\n",
            ci,
        )


def test_dependency_audit_preserves_every_platform_and_python_version() -> None:
    requirement_batches = runpy.run_path(str(ROOT / "tools/audit_dependencies.py"))[
        "requirement_batches"
    ]

    batches = requirement_batches("""
# universal export
urllib3==2.8.0
numpy==2.4.6 ; python_full_version < '3.12'
numpy==2.5.1 ; python_full_version >= '3.12'
msplat==1.1.4 ; sys_platform == 'darwin'
pefile==2024.8.26 ; sys_platform == 'win32'
urllib3==2.8.0
""")
    assert batches == [
        {
            "urllib3": "urllib3==2.8.0",
            "numpy": "numpy==2.4.6",
            "msplat": "msplat==1.1.4",
            "pefile": "pefile==2024.8.26",
        },
        {"numpy": "numpy==2.5.1"},
    ]
    for unsupported in ("# empty export", "package>=1", "package @ https://example.com/pkg.whl"):
        try:
            requirement_batches(unsupported)
        except ValueError:
            pass
        else:
            raise AssertionError(f"audit must fail instead of skipping {unsupported}")


def test_contributing_python_gates_use_uv_on_stock_macos() -> None:
    contributing = CONTRIBUTING.read_text(encoding="utf-8")

    assert "uv run --no-sync python tests/test_supply_chain_configuration.py" in contributing
    assert "uv run --no-sync pytest" in contributing
    assert "uv run --no-sync ruff check ." in contributing
    assert not re.search(r"^python\b", contributing, flags=re.MULTILINE)
    assert not re.search(r"^ruff\b", contributing, flags=re.MULTILINE)


def test_windows_ci_runs_documented_path_and_subprocess_sensitive_pytest_suites() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")

    windows_job = re.search(
        r"^  windows-package:\n(?P<body>.*?)(?=^  [a-z][\w-]*:\n|\Z)",
        ci,
        flags=re.MULTILINE | re.DOTALL,
    )

    assert windows_job is not None
    body = windows_job.group("body")
    assert "Test Windows-sensitive Python suites" in body
    assert "tests/cli" in body
    assert "tests/backend/test_settings_router.py" in body
    assert (
        "tests/backend/test_ingest_orchestrator.py::"
        "test_run_disambiguates_duplicate_nested_basenames_and_thumbnails"
    ) in body
    assert "The Windows job intentionally runs the CLI suite" in body
    assert "path, subprocess, and redirected-stream behavior" in body


def test_packaged_browser_checks_use_the_smoked_image_and_keep_failure_traces() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    assert re.search(r"^  schedule:\n    - cron:", ci, re.MULTILINE)
    assert "  push:\n    branches: [main]" in ci
    assert re.search(r"^  pull_request:\n    types: .*labeled", ci, re.MULTILINE)
    job = ci.split("\n  docker-build:", 1)[1].split("\n  distribution:", 1)[0]
    assert "github.event_name != 'pull_request'" in job
    # tools/ci_lanes.py reads the run-e2e label now; tests/test_ci_lane_map.py covers it.
    assert "needs.changes.outputs.e2e != 'false'" in job
    assert job.index("docker build") < job.index("Smoke container health") < job.index("npm ci")
    assert "npm audit --audit-level=moderate" in job
    assert "playwright install --with-deps chromium" in job
    assert "npm test" in job
    assert "failure()" in job and "path: e2e/test-results/" in job
    assert "continue-on-error" not in job


def test_reusable_ci_builds_and_smokes_the_wheel_distribution() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")

    assert re.search(r"^\s{2}workflow_call:\s*$", ci, flags=re.MULTILINE)
    assert re.search(r"^  distribution:\n", ci, flags=re.MULTILINE)
    assert "uv build" in ci
    assert "uv venv --clear" in ci
    assert "uv pip install --python" in ci
    assert "dist/*.whl" in ci
    assert re.search(r'wheel-venv/bin/drone-video-geotagger" --help', ci)
    assert re.search(r'wheel-venv/bin/dvg-pipeline" --help', ci)


def test_tag_release_invokes_reusable_full_verification_before_publication() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    release = RELEASE_WORKFLOW.read_text(encoding="utf-8")

    assert re.search(r'^\s{4}tags:\n\s{6}- "v\*"$', release, flags=re.MULTILINE)
    for job in (
        "test",
        "frontend",
        "docker-build",
        "distribution",
        "windows-package",
        "macos-package",
    ):
        assert re.search(rf"^  {job}:\n", ci, flags=re.MULTILINE)
    assert re.search(
        r'^  verification:\n(?:.*\n)*?^    uses: \.\/\.github\/workflows\/ci\.yml$',
        release,
        flags=re.MULTILINE,
    )
    assert re.search(
        r"^  publish-frontend-dist:\n(?:.*\n)*?^    needs: \[verification, frontend-dist\]$",
        release,
        flags=re.MULTILINE,
    )


def test_release_download_pattern_matches_ci_native_bundle_artifact_names() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    release = RELEASE_WORKFLOW.read_text(encoding="utf-8")

    # The upload-artifact `name:` for each native packaging job, minus the
    # `${{ github.sha }}` suffix. If a job renames its artifact, this must be
    # updated in lockstep with the release download pattern below it.
    assert "name: macos-arm64-${{ github.sha }}" in ci
    assert "name: windows-x64-${{ github.sha }}" in ci
    # Old, mislabelled name (windows-package runs on windows-latest, which is
    # x64) must not reappear.
    assert "windows-arm64" not in ci
    assert "windows-arm64" not in release

    # actions/download-artifact matches `pattern:` with minimatch, which has
    # no `a|b` alternation outside of an extglob group (`@(a|b)`); a bare
    # `a-*|b-*` never matches either name. Pin the extglob form and pin it to
    # exactly the two native bundle prefixes above.
    pattern_match = re.search(r'pattern:\s*"([^"]+)"', release)
    assert pattern_match is not None
    assert pattern_match.group(1) == "@(macos-arm64|windows-x64)-*"

    # The pinned actions/download-artifact@3e5f45b2c... (v8.0.1) has no
    # `if-no-artifact-found` input at all (its inputs are exactly: name,
    # artifact-ids, path, pattern, merge-multiple, github-token, repository,
    # run-id, skip-decompress, digest-mismatch) -- Actions warns and ignores
    # unknown inputs rather than failing, so that key would be a silent no-op
    # guard. Don't let it (or continue-on-error) creep back in.
    download_job = re.search(
        r"Download native bundle artifacts\n(?P<body>(?:.*\n)*?)\n",
        release,
    )
    assert download_job is not None
    assert "continue-on-error" not in download_job.group("body")
    assert "if-no-artifact-found" not in download_job.group("body")

    # The real guard lives on the release upload step: each native deliverable
    # is listed explicitly (not `native-artifacts/*`) so a missing bundle
    # fails the release (fail_on_unmatched_files: true fails per unmatched
    # entry, not only when every entry is unmatched) instead of publishing
    # partially, and so the macOS evidence files that land in the same
    # merge-multiple directory (macos-build.log, macos-smoke.log,
    # macos-system-resources.json) are never uploaded as public release
    # assets.
    assert "fail_on_unmatched_files: true" in release
    assert "native-artifacts/macos-arm64-bundle.zip" in release
    assert "native-artifacts/macos-arm64-bundle.zip.sha256" in release
    assert "native-artifacts/windows-x64-bundle.zip" in release
    assert "native-artifacts/*" not in release


def test_docker_uses_locked_uv_runtime_environment_and_ci_smokes_health() -> None:
    dockerfile = DOCKERFILE.read_text(encoding="utf-8")
    ci = CI_WORKFLOW.read_text(encoding="utf-8")

    assert "COPY pyproject.toml uv.lock README.md LICENSE ./" in dockerfile
    # A pull request that only removes the README runs this script and no image build.
    assert (ROOT / "README.md").is_file()
    assert "uv sync --frozen --no-dev --group backend --group reconstruction" in dockerfile
    assert "pip install" not in dockerfile
    assert "docker run --detach" in ci
    assert "http://127.0.0.1:8000/health" in ci
    assert "docker logs telemetry-frame-mapper-ci" in ci
    assert "exports:/app/exports:ro" in ci
    assert "exports:/app/exports:rw" in ci
    assert "Runtime directory not writable" in ci
    assert "telemetry-frame-mapper:ci python - < tools/docker_colmap_smoke.py" in ci


def test_dockerfile_images_are_pinned_by_digest() -> None:
    dockerfile = DOCKERFILE.read_text(encoding="utf-8")
    digest = r"@sha256:[0-9a-f]{64}"
    stages = set(re.findall(r"^FROM\s+\S+\s+AS\s+(\S+)", dockerfile, flags=re.MULTILINE | re.I))
    from_images = re.findall(r"^FROM\s+(\S+)", dockerfile, flags=re.MULTILINE | re.I)
    copy_images = [
        image
        for image in re.findall(r"^COPY\s+--from=(\S+)", dockerfile, flags=re.MULTILINE | re.I)
        if image not in stages
    ]
    syntax = re.findall(r"^#\s*syntax=(\S+)", dockerfile, flags=re.MULTILINE)

    assert from_images
    assert copy_images  # the uv binary comes from an external image
    for image in [*from_images, *copy_images, *syntax]:
        # Keep the tag for readers and Dependabot; the digest is what Docker resolves.
        assert re.fullmatch(r"[^\s@:]+:[^\s@:]+" + digest, image), image


def test_docker_runtime_runs_as_non_root_user_that_owns_runtime_writes() -> None:
    dockerfile = DOCKERFILE.read_text(encoding="utf-8")
    runtime = dockerfile[dockerfile.rindex("\nFROM ") :]
    users = re.findall(r"^USER\s+(\S+)", runtime, flags=re.MULTILINE)
    cmd = re.search(r"^CMD\s", runtime, flags=re.MULTILINE)

    assert users, "the runtime stage must drop root with a USER directive"
    assert users[-1] not in {"root", "0", "0:0"}
    assert cmd is not None
    assert runtime.rindex("\nUSER ") < cmd.start()
    user = users[-1]
    # Everything the app writes at runtime (DB, drop folder, derived files, exports, logs,
    # Settings' atomic config.yaml replace, and the share signing key beside exports/).
    chown = re.search(rf"chown\s+{re.escape(user)}:{re.escape(user)}\s+([^\n]+)", runtime)
    assert chown is not None
    owned = set(chown.group(1).split())
    for path in ("/app", "/app/data", "/app/imports", "/app/processed", "/app/exports"):
        assert path in owned, path
    assert "/app/logs" in owned
    assert re.search(r"mkdir -p data imports processed exports logs", runtime)


def test_splat_transform_cli_is_pinned_locked_and_never_fetched_at_run_time() -> None:
    package = json.loads(SPLAT_TRANSFORM_PACKAGE.read_text(encoding="utf-8"))
    lock = json.loads(SPLAT_TRANSFORM_LOCK.read_text(encoding="utf-8"))
    service = SPLAT_TRANSFORM_SERVICE.read_text(encoding="utf-8")
    name = "@playcanvas/splat-transform"

    version = package["dependencies"][name]
    assert re.fullmatch(r"\d+\.\d+\.\d+", version), version
    assert lock["packages"][""]["dependencies"][name] == version
    locked = lock["packages"][f"node_modules/{name}"]
    assert locked["version"] == version
    assert locked["resolved"].startswith("https://registry.npmjs.org/")
    for path, entry in lock["packages"].items():
        if path:
            assert entry["integrity"].startswith("sha512-"), path
    # Exercise the real CLI with pytest on at least one Linux runner.
    python_job = CI_WORKFLOW.read_text(encoding="utf-8").split("\n  frontend:", 1)[0]
    assert "npm ci --prefix tools/splat-transform" in python_job
    assert "actions/setup-node@" in python_job
    # The backend runs that locked install from its directory and never lets npx download.
    assert '"--no-install"' in service
    assert "cwd=str(SPLAT_TRANSFORM_TOOL_DIR)" in service
    assert not re.search(r"npx[^\n]*,\s*\"@playcanvas/splat-transform\"", service)
    assert 'directory: "/tools/splat-transform"' in DEPENDABOT.read_text(encoding="utf-8")


def test_dependabot_keeps_docker_base_image_digests_current() -> None:
    dependabot = DEPENDABOT.read_text(encoding="utf-8")

    assert 'package-ecosystem: "docker"' in dependabot


def test_ci_and_release_actions_are_immutable_and_write_scope_is_publication_job_only() -> None:
    ci = CI_WORKFLOW.read_text(encoding="utf-8")
    release = RELEASE_WORKFLOW.read_text(encoding="utf-8")
    workflows = ci + "\n" + release
    action_refs = re.findall(r"^\s*uses:\s+[^@\s]+@([^\s#]+)", workflows, flags=re.MULTILINE)
    pinned_actions = re.findall(
        r"^\s*uses:\s+[^@\s]+@[0-9a-f]{40}\s+# v[^\s]+", workflows, flags=re.MULTILINE
    )

    assert action_refs
    assert all(re.fullmatch(r"[0-9a-f]{40}", ref) for ref in action_refs)
    assert len(pinned_actions) == len(action_refs)
    assert re.search(r"^permissions:\n\s+contents: read$", release, flags=re.MULTILINE)
    assert re.search(
        r"^  publish-frontend-dist:\n(?:.*\n)*?^    permissions:\n      contents: write$",
        release,
        flags=re.MULTILINE,
    )
    assert len(re.findall(r"contents: write", release)) == 1


def test_dependabot_keeps_github_actions_updates_enabled() -> None:
    dependabot = DEPENDABOT.read_text(encoding="utf-8")

    assert 'package-ecosystem: "github-actions"' in dependabot
    # The pip ecosystem bumps pyproject.toml without uv.lock, so CI's `uv lock --check` fails every
    # Python update (#797, #932); the uv ecosystem updates both.
    assert 'package-ecosystem: "uv"' in dependabot
    assert 'package-ecosystem: "pip"' not in dependabot


if __name__ == "__main__":
    test_release_version_declarations_agree()
    test_ci_uses_locked_uv_environment_and_audits_runtime_groups()
    test_an_advisory_cannot_hide_test_results()
    test_ci_audits_all_locked_groups_and_platforms_and_both_npm_lockfiles()
    test_dependency_audit_preserves_every_platform_and_python_version()
    test_measure_coverage_on_pull_requests_and_nightly()
    test_msplat_group_is_platform_pinned_locked_and_gated()
    test_contributing_python_gates_use_uv_on_stock_macos()
    test_windows_ci_runs_documented_path_and_subprocess_sensitive_pytest_suites()
    test_packaged_browser_checks_use_the_smoked_image_and_keep_failure_traces()
    test_reusable_ci_builds_and_smokes_the_wheel_distribution()
    test_tag_release_invokes_reusable_full_verification_before_publication()
    test_release_download_pattern_matches_ci_native_bundle_artifact_names()
    test_docker_uses_locked_uv_runtime_environment_and_ci_smokes_health()
    test_dockerfile_images_are_pinned_by_digest()
    test_docker_runtime_runs_as_non_root_user_that_owns_runtime_writes()
    test_splat_transform_cli_is_pinned_locked_and_never_fetched_at_run_time()
    test_dependabot_keeps_docker_base_image_digests_current()
    test_ci_and_release_actions_are_immutable_and_write_scope_is_publication_job_only()
    test_dependabot_keeps_github_actions_updates_enabled()
