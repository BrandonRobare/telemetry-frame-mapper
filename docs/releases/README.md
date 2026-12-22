# Release roadmap

**Status on 2026-12-21** · [GitHub milestones](https://github.com/BrandonRobare/telemetry-frame-mapper/milestones) · [Release checklist](PLAYBOOK.md) · [Tesla design](../tesla/README.md) · [Research](../tesla/RESEARCH.md)

[**v3.0.0**](https://github.com/BrandonRobare/telemetry-frame-mapper/releases/tag/v3.0.0) is the latest published release. The [v3.2.0 candidate](v3.2.md) has an [upgrade guide](../../release-notes/v3.2.0.md) and [passing CI](https://github.com/BrandonRobare/telemetry-frame-mapper/actions/runs/50804608054) at [`523ce4e`](https://github.com/BrandonRobare/telemetry-frame-mapper/commit/523ce4ed6210734038c8e7733469a9df866327e1). Confirm the physical M5 runner is available before tagging.

The [TeslaCam developer preview](../tesla/INSPECT.md) takes an existing scene. Footage import and generation remain scheduled for v3.8 and v3.9.

## Milestones

The guides list dependencies and acceptance tests. Task letters are local to each release.
See the linked GitHub issues for ownership and progress.

| Guide | GitHub | Next steps | Evidence required to finish |
|---|---|---|---|
| [v3.1 · CUDA parity](v3.1.md) | [23](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/23) | #853 and existing Metal evidence review, then #784. Use the same hardware window for #794. | Paired, checksummed comparison or a documented valid miss, four real-device checks and #850 disposition. |
| [v3.2 · Correctness](v3.2.md) | [24](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/24) | Review the upgrade evidence for #1015 and #1067. Check the hardware gate before publication. | Combined dependency checks, an upgrade walkthrough and notes for the chosen tag. |
| [v3.3 · Test strategy](v3.3.md) | [25](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/25) | Migration, worker and API contracts merged. Verify #959 and #961, then wire #957. | Contracts, coverage, browser smoke, selective PR checks and full release verification. |
| [v3.4 · Reliability](v3.4.md) | [26](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/26) | #1003 closed. Review the remaining #1005 transit limits. Prioritize durable jobs, single-start and atomic outputs. | Nine audit items and eleven follow-ups exercised with failure cases. |
| [v3.5 · Performance](v3.5.md) | [27](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/27) | Record baselines for #974–976, then divide work by subsystem. | Reproducible performance deltas with identical results and published budgets. |
| [v3.6 · Maintainability](v3.6.md) | [28](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/28) | Separate service, CLI and typed viewer tracks. | Stable APIs, PLY and workflow contracts plus passing complexity and type checks. |
| [v3.7 · Scene compatibility](v3.7.md) | [29](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/29) | Use the merged converter and viewer to compare a private scene with Live at the same time (#1050). | A verified static instant from an existing, privately held scene. |
| [v3.8 · TeslaCam import](v3.8.md) | [30](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/30) | Session source and clip inventory in parallel, then sync and selection UI. | Reopen a short window, explain gaps and preserve originals. |
| [v3.9 · Local generator](v3.9.md) | [31](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/31) | Runner probe and attempt history, supervised worker, atomic publication, Pipeline UI. | One real calibrated six-camera window through the offline viewer, with recovery. |
| [v3.10 · Route and visual rig](v3.10.md) | [32](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/32) | Route UI and no-GPS visual solve, then train and qualify both paths. | Time-aligned route, independently proven no-GPS scene, negative case and support matrix. |

## Scheduling decisions

- **Parallel work.** Coverage and packaged browser tests can proceed while the release owner checks the candidate. Keep a single owner for CI workflow edits. Real-scene review is independent of those tasks.
- **Protect shared files.** Integrate #967, #968 and #1007 before a new heavy job. Coordinate changes to `reconstruction.py` with #977, shared probing with #980, and viewer work with #981. A bounded fixture experiment can proceed independently of the general refactors.
- **Keep hardware evidence separate.** No trusted CUDA runner was listed on the review date. Continue product work while v3.1 awaits hardware. Do not run untrusted PR code on an accelerator host.
- **Use a single increasing tag sequence.** Milestones organize scope. They do not promise ten tags, dates or releases in numerical order. If the next shipped version combines work, include every change since the last tag, record which milestones it covers and avoid a later backdated lower version. Do not close an unresolved hardware milestone to make a release appear complete.
- **Keep historical records.** The [2026-09-29 audit](../audit/README.md) explains the original findings. Its bootstrap script predates follow-up work. GitHub owns current assignments. Twelve completed historical milestones through v3.0 were closed during this review without creating releases or closing individual issues.

The [release checklist](PLAYBOOK.md) covers setup, tests, review and rollback. Release announcements belong in [release-notes](../../release-notes/) only when there is an actual candidate.
