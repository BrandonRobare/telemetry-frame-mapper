# Release roadmap

> **Note, 2026-12-24.** The owner decided that the app builds Tesla scenes with its own camera
> layout and Mac trainer, not with Dashsplat
> ([#1184](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1184),
> [#1187](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1187),
> [#1188](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1188)). Dashsplat steps in the guides are
> history.

**Status on 2026-12-26** · [GitHub milestones](https://github.com/BrandonRobare/telemetry-frame-mapper/milestones) · [Release checklist](PLAYBOOK.md) · [Tesla design](../tesla/README.md) · [Research](../tesla/RESEARCH.md)

[**v3.5.0**](https://github.com/BrandonRobare/telemetry-frame-mapper/releases/tag/v3.5.0) is the latest published release. It covers v3.5 and the v3.4 work that was not in v3.2.0. See the [upgrade guide](../../release-notes/v3.5.0.md) and the [release evidence](v3.5.md). Before the next release, update Pillow once a fix is published, because the accepted advisory covers only the `v3.5.0` tag, and confirm the physical M5 runner is available.

Not yet in a published release: TeslaCam import, timing, windows, route, and building and viewing a 3D scene on an Apple silicon Mac ([what works](../PLATFORM-MATRIX.md#tesla-dashcam)). The [developer preview](../tesla/INSPECT.md) takes an existing Dashsplat scene.

## Milestones

Every milestone has a version number. v4.1 to v4.4 are skipped, because they belong to the closed
Tesla milestones, whose finished work ships in v4.0. See the linked GitHub issues for progress.

| Order | Milestone | Starts when | Done when |
|---|---|---|---|
| 1 | [v4.0: one app for drone and Tesla captures](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/33) ([guide](v4.0.md)) | Now | v4.0.0 is published and [#1138](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1138) is closed. It waits for the Pillow update ([#1104](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1104)), the Mac picture-size fix ([#1202](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1202)) and an upgrade check. |
| 2 | [v4.0.1: no lost work, no false messages](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/37) | v4.0.0 is out | Every issue is closed and v4.0.1 is published. The two Storage fixes ([#1238](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1238), [#1239](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1239)) go first, because both problems can destroy data for good. |
| 3 | [v4.5: results you can trust](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/34) | v4.0.0 is out | Every issue is closed, and the Mac and NVIDIA comparison has been repeated ([#850](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/850)). |
| 4 | [v4.6: Tesla scenes, finish and qualify](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/32) | [#1202](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1202) is merged and there is an evening for real runs | The support table names what was tested, including one failed case ([#1066](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1066)). |
| 5 | [v4.7: work with a finished scene](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/35) | v4.5 is finished | The clean-up button ships ([#1224](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1224)) and each trial has a recorded yes or no. |
| 6 | [v4.8: easier to use and share](https://github.com/BrandonRobare/telemetry-frame-mapper/milestone/36) | v4.5 is finished | Map files ([#1229](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1229)), saved sessions ([#1230](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1230)) and the "Notify me" button ([#1231](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1231)) ship. |

v4.8 can go before v4.7. If it does, the two swap numbers, so that release tags keep increasing.

Work that waits for a real file, a user or a free slot is in one list, [#1215](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1215).

### Closed on 2026-12-26

| Guide | Result |
|---|---|
| [v3.1 · CUDA parity](v3.1.md) | The comparison passed on 2026-12-24. [#850](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/850) stays open to repeat it on picture sizes the Mac trainer handles. |
| [v3.3 · Test strategy](v3.3.md) | Finished. Nightly Python tests on `main` run again once [#1104](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1104) is done. |
| [v3.4 · Reliability](v3.4.md) | Finished, except a time limit for COLMAP ([#1209](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1209)). [#1013](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1013) was dropped, because SuGaR export is planned for removal. |
| [v3.5 · Performance](v3.5.md) | Released as v3.5.0. |
| [v4.1](v4.1.md), [v4.2](v4.2.md), [v4.3](v4.3.md) and [v4.4](v4.4.md) · Tesla | Mostly merged, by another design than the guides describe. What is left moved to v4.6. |

[v3.2](v3.2.md) and [v3.6](v3.6.md) were closed earlier. v3.6 and v4.0 are not yet in a published release.

## Scheduling decisions

- **v4 starts with the interface, and ships the first Tesla scenes.** On 2026-12-23 the Tesla milestones v3.7 to v3.10 became v4.1 to v4.4, and v4.0 became a UI refactor for both capture sources. On 2026-12-26 what was left of those four moved to one milestone, v4.6. v4.0 ships the Tesla work already on `main`, labelled "early". Issue links to the older guides keep working because they point to a fixed commit.
- **Keep the next milestone small.** A new issue enters v4.5 only when one leaves.
- **Parallel work.** Coverage and packaged browser tests can proceed while the release owner checks the candidate. Keep a single owner for CI workflow edits. Real-scene review is independent of those tasks.
- **Protect shared files.** Integrate #967, #968 and #1007 before a new heavy job. A bounded fixture experiment can proceed independently of the general refactors.
- **Keep hardware evidence separate.** The NVIDIA side of a comparison is run by hand; no standing runner is planned. Do not run untrusted PR code on an accelerator host.
- **Use a single increasing tag sequence.** Milestones organize scope. They do not promise a tag for each one, a date or releases in numerical order. If the next shipped version combines work, include every change since the last tag, record which milestones it covers and avoid a later backdated lower version. Do not close an unresolved hardware milestone to make a release appear complete.
- **Keep historical records.** The [2026-09-29 audit](../audit/README.md) explains the original findings. Its bootstrap script predates follow-up work. GitHub owns current assignments. Twelve completed historical milestones through v3.0 were closed during this review without creating releases or closing individual issues.

The [release checklist](PLAYBOOK.md) covers setup, tests, review and rollback. Release announcements belong in [release-notes](../../release-notes/) only when there is an actual candidate.
