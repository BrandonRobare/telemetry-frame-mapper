# Release roadmap and agent assignments

**Planning baseline · 2026-12-13** · [GitHub milestones](https://github.com/BrandonRobare/telemetry-frame-mapper/milestones) · [Agent playbook](PLAYBOOK.md) · [Tesla design](../tesla/README.md) · [Research](../tesla/RESEARCH.md)

[**v3.0.0**](https://github.com/BrandonRobare/telemetry-frame-mapper/releases/tag/v3.0.0) is the latest published release at this snapshot. [Main at 68f1a60](https://github.com/BrandonRobare/telemetry-frame-mapper/commit/68f1a6070ebb72d5df624f555343abcc2977ec43) is 92 commits ahead of that tag. [CI on that commit](https://github.com/BrandonRobare/telemetry-frame-mapper/actions/runs/43783269382) passed. The correctness fixes have merged, the next upgrade notes are missing, and test work is partly merged. The shipped app supports DJI workflows. **Tesla Dashcam generation is planned.**

## Sprint handoff · 2026-12-14

Check the draft status and current head on GitHub before assigning work. These three proposed changes have separate reviews. A draft alone does not close a milestone.

| Work | Implementation | Next action |
|---|---|---|
| Dependency audits · #1067 | [PR #1069](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1069) | Review the three lockfile updates together first. Recheck each dependent branch against main after integration. |
| Upgrade guide and two reliability fixes · #1015, #1003, #1005 | [PR #1071](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1071) | Review the [candidate instructions](https://github.com/BrandonRobare/telemetry-frame-mapper/blob/a8c03798c5d801bcd03a2f2e05173b1add5f3089/release-notes/v3.2.0.md) and decide the release scope before tagging. |
| Read-only scene inventory · #1048 | [PR #1070](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1070) | Assign [#1049](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1049) against the inspector and its synthetic builder. Leave private scene sign-off open. |

## Pick an assignment

Start with one task in the linked guide. The letters A–E refer to tasks within a single release. The guide defines dependencies and the release check. Use the GitHub issue for current ownership and discussion. Each open milestone has a guide, including the hardware track.

| Guide | GitHub | Work to dispatch | Evidence required to finish |
|---|---|---|---|
| [v3.1 · CUDA parity](v3.1.md) | [23](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/23) | #853 and existing Metal evidence review, then #784. Use the same hardware window for #794. | Paired, checksummed comparison or a documented valid miss, four real-device checks and #850 disposition. |
| [v3.2 · Correctness](v3.2.md) | [24](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/24) | Run [#1067](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1067) dependency checks alongside [#1015](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1015). All 15 fixes and #937 closed. | Combined dependency checks, an upgrade walkthrough and notes for the chosen tag. |
| [v3.3 · Test strategy](v3.3.md) | [25](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/25) | Resume [#1020](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1020), [#1021](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1021) and [#1022](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1022). | Contracts, coverage, browser smoke, selective PR checks and full release verification. |
| [v3.4 · Reliability](v3.4.md) | [26](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/26) | Review #1003 and #1005 together in #1071. Prioritize durable jobs, single-start and atomic outputs for future adapters. | Nine audit items and eleven follow-ups exercised with failure cases. |
| [v3.5 · Performance](v3.5.md) | [27](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/27) | Record baselines for #974–976, then divide work by subsystem. | Reproducible performance deltas with identical results and published budgets. |
| [v3.6 · Maintainability](v3.6.md) | [28](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/28) | Separate service, CLI and typed viewer tracks. | Stable APIs, PLY and workflow contracts plus passing complexity and type checks. |
| [v3.7 · Scene compatibility](v3.7.md) | [29](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/29) | Verify [#1048](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1048) on synthetic data. Follow with conversion and a viewer review. | A verified static instant from an existing, privately held scene. |
| [v3.8 · TeslaCam import](v3.8.md) | [30](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/30) | Session source and clip inventory in parallel, then sync and selection UI. | Reopen a short window, explain gaps and preserve originals. |
| [v3.9 · Local generator](v3.9.md) | [31](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/31) | Runner probe and attempt history, supervised worker, atomic publication, Pipeline UI. | One real calibrated six-camera window through the offline viewer, with recovery. |
| [v3.10 · Route and visual rig](v3.10.md) | [32](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/32) | Route UI and no-GPS visual solve, then train and qualify both paths. | Time-aligned route, independently proven no-GPS scene, negative case and support matrix. |

## Scheduling decisions

- **Parallel work.** Split review of the v3.2 upgrade and the two v3.4 fixes from v3.7 conversion work. Keep the three existing v3.3 draft owners separate. Resolve the reported #1022 conflict against current main before depending on its generated types. Check the draft state again first.
- **Protect shared files.** Integrate #967, #968 and #1007 before a new heavy job. Coordinate changes to `reconstruction.py` with #977, shared probing with #980, and viewer work with #981. A bounded fixture experiment can proceed independently of the general refactors.
- **Keep hardware evidence separate.** No trusted CUDA runner was listed on the review date. Continue product work while v3.1 awaits hardware. Do not run untrusted PR code on an accelerator host.
- **Use a single increasing tag sequence.** Milestones organize scope. They do not promise ten tags, dates or releases in numerical order. If the next shipped version combines work, include every change since the last tag, record which milestones it covers and avoid a later backdated lower version. Do not close an unresolved hardware milestone to make a release appear complete.
- **Keep historical records.** The [2026-09-29 audit](../audit/README.md) explains the original findings. Its bootstrap script predates follow-up work. GitHub owns current assignments. Twelve completed historical milestones through v3.0 were closed during this review without creating releases or closing individual issues.

The [shared playbook](PLAYBOOK.md) includes a copyable assignment, check commands, review evidence and rollback rules. Release announcements belong in [release-notes](../../release-notes/) only when there is an actual candidate.
