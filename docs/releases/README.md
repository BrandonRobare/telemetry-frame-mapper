# Release roadmap

**Planning baseline · 2026-12-13** · [GitHub milestones](https://github.com/BrandonRobare/telemetry-frame-mapper/milestones) · [Release checklist](PLAYBOOK.md) · [Tesla design](../tesla/README.md) · [Research](../tesla/RESEARCH.md)

[**v3.0.0**](https://github.com/BrandonRobare/telemetry-frame-mapper/releases/tag/v3.0.0) is the latest published release at this snapshot. [Main at 68f1a60](https://github.com/BrandonRobare/telemetry-frame-mapper/commit/68f1a6070ebb72d5df624f555343abcc2977ec43) is 92 commits ahead of that tag. [CI on that commit](https://github.com/BrandonRobare/telemetry-frame-mapper/actions/runs/43783269382) passed. The correctness fixes have merged. The next upgrade guide is in review. The shipped app supports DJI workflows. **Tesla Dashcam generation is planned.**

## Open reviews · 2026-12-14

The release candidate, scene inspector and roadmap all depend on the same lockfile updates. Review those first.

| Work | Implementation | Next action |
|---|---|---|
| Dependency audits · #1067 | [PR #1072](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1072) | Review the three lockfile updates together first. Recheck each dependent branch against main after integration. |
| Upgrade guide and two reliability fixes · #1015, #1003, #1005 | [PR #1077](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1077) | Review the [candidate instructions](https://github.com/BrandonRobare/telemetry-frame-mapper/blob/9a8ee817158a862030d059552137936abd81db2d/release-notes/v3.2.0.md) and decide the release scope before tagging. |
| Read-only scene inventory · #1048 | [PR #1073](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1073) | Build [#1049](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1049) using the synthetic fixture. A private scene is still needed for viewer validation. |

## Milestones

The guides list dependencies and acceptance tests. Task letters are local to each release.
See the linked GitHub issues for ownership and progress.

| Guide | GitHub | Next steps | Evidence required to finish |
|---|---|---|---|
| [v3.1 · CUDA parity](v3.1.md) | [23](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/23) | #853 and existing Metal evidence review, then #784. Use the same hardware window for #794. | Paired, checksummed comparison or a documented valid miss, four real-device checks and #850 disposition. |
| [v3.2 · Correctness](v3.2.md) | [24](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/24) | Run [#1067](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1067) dependency checks alongside [#1015](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1015). All 15 fixes and #937 closed. | Combined dependency checks, an upgrade walkthrough and notes for the chosen tag. |
| [v3.3 · Test strategy](v3.3.md) | [25](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/25) | Resume [#1074](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1074), [#1075](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1075) and [#1076](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1076). | Contracts, coverage, browser smoke, selective PR checks and full release verification. |
| [v3.4 · Reliability](v3.4.md) | [26](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/26) | Review #1003 and #1005 together in #1077. Prioritize durable jobs, single-start and atomic outputs for future adapters. | Nine audit items and eleven follow-ups exercised with failure cases. |
| [v3.5 · Performance](v3.5.md) | [27](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/27) | Record baselines for #974–976, then divide work by subsystem. | Reproducible performance deltas with identical results and published budgets. |
| [v3.6 · Maintainability](v3.6.md) | [28](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/28) | Separate service, CLI and typed viewer tracks. | Stable APIs, PLY and workflow contracts plus passing complexity and type checks. |
| [v3.7 · Scene compatibility](v3.7.md) | [29](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/29) | Verify [#1048](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1048) on synthetic data. Follow with conversion and a viewer review. | A verified static instant from an existing, privately held scene. |
| [v3.8 · TeslaCam import](v3.8.md) | [30](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/30) | Session source and clip inventory in parallel, then sync and selection UI. | Reopen a short window, explain gaps and preserve originals. |
| [v3.9 · Local generator](v3.9.md) | [31](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/31) | Runner probe and attempt history, supervised worker, atomic publication, Pipeline UI. | One real calibrated six-camera window through the offline viewer, with recovery. |
| [v3.10 · Route and visual rig](v3.10.md) | [32](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/32) | Route UI and no-GPS visual solve, then train and qualify both paths. | Time-aligned route, independently proven no-GPS scene, negative case and support matrix. |

## Scheduling decisions

- **Parallel work.** The v3.7 converter can proceed while the upgrade and reliability changes are under review. Resolve the reported #1076 conflict against current main before depending on its generated types. Check the draft state again first.
- **Protect shared files.** Integrate #967, #968 and #1007 before a new heavy job. Coordinate changes to `reconstruction.py` with #977, shared probing with #980, and viewer work with #981. A bounded fixture experiment can proceed independently of the general refactors.
- **Keep hardware evidence separate.** No trusted CUDA runner was listed on the review date. Continue product work while v3.1 awaits hardware. Do not run untrusted PR code on an accelerator host.
- **Use a single increasing tag sequence.** Milestones organize scope. They do not promise ten tags, dates or releases in numerical order. If the next shipped version combines work, include every change since the last tag, record which milestones it covers and avoid a later backdated lower version. Do not close an unresolved hardware milestone to make a release appear complete.
- **Keep historical records.** The [2026-09-29 audit](../audit/README.md) explains the original findings. Its bootstrap script predates follow-up work. GitHub owns current assignments. Twelve completed historical milestones through v3.0 were closed during this review without creating releases or closing individual issues.

The [release checklist](PLAYBOOK.md) covers setup, tests, review and rollback. Release announcements belong in [release-notes](../../release-notes/) only when there is an actual candidate.
