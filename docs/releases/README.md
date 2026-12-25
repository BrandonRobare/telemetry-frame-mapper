# Release roadmap

> **Note, 2026-12-24.** The owner decided that the app builds Tesla scenes with its own camera
> layout and Mac trainer, not with Dashsplat
> ([#1184](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1184),
> [#1187](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1187),
> [#1188](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1188)). Dashsplat steps in the guides are
> history.

**Status on 2026-12-23** · [GitHub milestones](https://github.com/BrandonRobare/telemetry-frame-mapper/milestones) · [Release checklist](PLAYBOOK.md) · [Tesla design](../tesla/README.md) · [Research](../tesla/RESEARCH.md)

[**v3.5.0**](https://github.com/BrandonRobare/telemetry-frame-mapper/releases/tag/v3.5.0) is the latest published release. It covers v3.5 and the v3.4 work that was not in v3.2.0. See the [upgrade guide](../../release-notes/v3.5.0.md) and the [release evidence](v3.5.md). Before the next release, update Pillow once a fix is published, because the accepted advisory covers only the `v3.5.0` tag, and confirm the physical M5 runner is available.

Not yet in a published release: TeslaCam import, timing, windows, route, and a backend job that builds a scene on an Apple silicon Mac ([what works](../PLATFORM-MATRIX.md#tesla-dashcam)). The [developer preview](../tesla/INSPECT.md) takes an existing Dashsplat scene.

## Milestones

The guides list dependencies and acceptance tests. Task letters are local to each release.
See the linked GitHub issues for ownership and progress.

| Guide | GitHub | Next steps | Evidence required to finish |
|---|---|---|---|
| [v3.1 · CUDA parity](v3.1.md) | [23](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/23) | #853 and existing Metal evidence review, then #784. Use the same hardware window for #794. | Paired, checksummed comparison or a documented valid miss, four real-device checks and #850 disposition. |
| [v3.2 · Correctness](v3.2.md) | [24](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/24) | Released as v3.2.0 on 2026-12-22. Still open: an upgrade check with a populated Windows project and the Pillow update ([#1104](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1104)). | Combined dependency checks, an upgrade walkthrough and notes for the chosen tag. |
| [v3.3 · Test strategy](v3.3.md) | [25](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/25) | Migration, worker and API contracts merged. Verify #959 and #961, then wire #957. | Contracts, coverage, browser smoke, selective PR checks and full release verification. |
| [v3.4 · Reliability](v3.4.md) | [26](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/26) | Released in v3.2.0 and v3.5.0, except #1013 and the Pillow update ([#1104](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1104)). | Nine audit items and eleven follow-ups exercised with failure cases. |
| [v3.5 · Performance](v3.5.md) | [27](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/27) | Released as v3.5.0 on 2026-12-23. GPU memory still needs measuring on a CUDA device. | Reproducible performance deltas with identical results and published budgets. |
| [v3.6 · Maintainability](v3.6.md) | [28](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/28) | All seven issues merged on 2026-12-23. Not yet in a published release. | Stable APIs, PLY and workflow contracts plus passing complexity and type checks. |
| [v4.0 · UI refactor](v4.0.md) | [33](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/33) | Tokens and fonts merged ([#1130](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1130)). Next: shared controls, one session state, new navigation, then the session sections and viewer. | Every current feature reachable, with keyboard, contrast and width checks in both themes. |
| [v4.1 · Scene compatibility](v4.1.md) | [29](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/29) | Use the merged converter and viewer to compare a private scene with Live at the same time (#1050). | A verified static instant from an existing, privately held scene. |
| [v4.2 · TeslaCam import](v4.2.md) | [30](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/30) | Session source and clip inventory in parallel, then sync and selection UI. | Reopen a short window, explain gaps and preserve originals. |
| [v4.3 · Local generator](v4.3.md) | [31](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/31) | Runner probe and attempt history, supervised worker, atomic publication, Pipeline UI. | One real calibrated six-camera window through the offline viewer, with recovery. |
| [v4.4 · Route and visual rig](v4.4.md) | [32](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/32) | Route UI and no-GPS visual solve, then train and qualify both paths. | Time-aligned route, independently proven no-GPS scene, negative case and support matrix. |

## Scheduling decisions

- **v4 starts with the interface.** On 2026-12-23 the Tesla milestones v3.7 to v3.10 became v4.1 to v4.4, and v4.0 became a UI refactor for both capture sources. Issue links to the older guides keep working because they point to a fixed commit.
- **Parallel work.** Coverage and packaged browser tests can proceed while the release owner checks the candidate. Keep a single owner for CI workflow edits. Real-scene review is independent of those tasks.
- **Protect shared files.** Integrate #967, #968 and #1007 before a new heavy job. A bounded fixture experiment can proceed independently of the general refactors.
- **Keep hardware evidence separate.** No trusted CUDA runner was listed on the review date. Continue product work while v3.1 awaits hardware. Do not run untrusted PR code on an accelerator host.
- **Use a single increasing tag sequence.** Milestones organize scope. They do not promise a tag for each one, a date or releases in numerical order. If the next shipped version combines work, include every change since the last tag, record which milestones it covers and avoid a later backdated lower version. Do not close an unresolved hardware milestone to make a release appear complete.
- **Keep historical records.** The [2026-09-29 audit](../audit/README.md) explains the original findings. Its bootstrap script predates follow-up work. GitHub owns current assignments. Twelve completed historical milestones through v3.0 were closed during this review without creating releases or closing individual issues.

The [release checklist](PLAYBOOK.md) covers setup, tests, review and rollback. Release announcements belong in [release-notes](../../release-notes/) only when there is an actual candidate.
