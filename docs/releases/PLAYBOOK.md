# Release checklist

[Release index](README.md) · [Development setup](../../CONTRIBUTING.md) · [Test strategy](../audit/TEST-STRATEGY.md) · [Release workflow](../../.github/workflows/release.yml)

## Scope and prerequisites

Each [milestone guide](README.md) lists its open issues, dependencies, tests and release criteria.
For a large issue such as #975, name the specific subsection in the pull request. Record the base
commit and check for an existing implementation before starting a new branch.

Confirm the current behavior with a failing test or a reproducible example. For a change that
crosses services, agree on the API or file format first. Coordinate edits to shared lockfiles,
Alembic revisions, generated type snapshots and CI workflows.

Use synthetic fixtures in CI. Keep original recordings, location data, identifying images, local
paths, secrets, weights and generated scenes out of source control and public logs. Hardware
tests and full reconstructions require separate scheduling.

Set `ISSUE` to the numeric GitHub issue before running the inspection block.

```sh
git status --short --branch
git log -1 --format='%h %s'
gh issue view "$ISSUE" --json title,state,milestone,body,comments
gh pr list --state open --json number,headRefName,isDraft,closingIssuesReferences
```

If no suitable environment exists, use a fresh checkout with Python 3.12 and Node 22.12+ for the baseline. Keep optional GPU environments separate.

```sh
uv lock --check
uv sync --frozen --group backend --group dev
npm ci --prefix frontend
```

Recheck current manifests if the npm workspace or dependency groups changed. Never sync a shared accelerator environment in a way that removes its optional packages.

## Pull request checks

- [ ] Add a focused test or a repeatable manual verification for documentation and hardware tasks. Confirm the initial failure is the expected one. Implement the task and demonstrate the correct result, the failure path and an unaffected workflow.
- [ ] Use service-layer logic, thin routers, confined paths, bounded argument-list subprocesses and lazy optional imports. For new Python tests, check `tests/classification.py` and `tests/test_markers_contract.py`. Include negative contract checks and regenerate client types if needed.
- [ ] For schema work add a new Alembic revision, preserve shipped IDs and compare a fresh DB with an upgraded populated copy. Validate references, indexes, startup, backup and recovery. For UI changes verify keyboard behavior, disabled states, errors, reload and narrow screens.
- [ ] Run the guide's targeted commands from the repository root. Commands naming future tests or scripts apply after implementing them. Verify a nonzero number of relevant tests ran. List live browser, hardware and external tool checks separately from tests that use mocks.
- [ ] Review the diff and create a focused commit. Follow the [PR template](../../.github/PULL_REQUEST_TEMPLATE.md). Use `Refs #N` for partial work and link existing drafts. Report a blocker with the failing command, sanitized evidence and the smallest missing prerequisite.

### Review evidence

| Field | Include |
|---|---|
| Scope | Issue, base and result SHAs, changed paths, user-visible result, dependency or API changes |
| Verification | Exact commands, environment, counts, expected vs observed behavior and skipped checks with reasons |
| Proof | Redacted logs, synthetic screenshots, schema comparison or benchmark table as applicable |
| Recovery | Failure injection result, rollback procedure, preserved inputs and prior artifacts |
| Follow-up | Open questions, outstanding acceptance criteria and related issues |

## Release owner checklist

For a release candidate run the full checks on the same SHA. Use the current CI workflows for platform-specific dependencies and auditing. For an individual change, list the checks that still need to run on the combined candidate.

```sh
git diff --check
uv run --no-sync python tests/test_supply_chain_configuration.py
uv run --no-sync ruff check .
uv run --no-sync pytest
npm --prefix frontend run lint
npm --prefix frontend test
npm --prefix frontend run build
```

- [ ] Compare the candidate with the latest published tag. Review unresolved milestone issues, open PRs, regressions and known limitations. Confirm CI, audits, packaging, browser checks once available, and each guide's manual gates against the candidate. Verify a real DJI CLI run with ffmpeg and exiftool. Qualify new hardware and installer claims separately.
- [ ] Update `CHANGELOG.md`, install and operator guides and the platform matrix. Record the actual tag, changes, upgrade actions, tested environments, limitations and recovery in `release-notes/<tag>.md`. The release workflow reads the exact tag filename. Planning guides are never shipped announcements.
- [ ] Synchronize `pyproject.toml`, `uv.lock`, CLI `__version__`, FastAPI version in `backend/main.py`, frontend manifest and lock, and Windows installer version. Check other packaging metadata on the candidate. Avoid global version replacements in historical fixtures.
- [ ] Verify backups on a copy and rehearse the guide's rollback. Restore the old app and its matching DB, config and artifacts together when compatibility changes. Never test destructive recovery against the only copy.
- [ ] Only the release owner authorizes a tag. On publication verify the tag SHA, release body, frontend zip, macOS zip and checksum, and Windows zip. Reopen a sample project with the distribution. Close a milestone only when its scope has evidence or an explicitly documented disposition. Record any remaining risks and the release that includes the work.
