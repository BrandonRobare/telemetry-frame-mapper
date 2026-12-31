# Tesla Dashcam reconstruction design

> **Note, 2026-12-24.** The owner decided that the app builds Tesla scenes with its own camera
> layout and Mac trainer, not with Dashsplat
> ([#1184](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1184),
> [#1187](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1187),
> [#1188](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1188)). The Dashsplat worker, conversion
> and publication parts of this design are history. What works today is in the
> [platform matrix](../PLATFORM-MATRIX.md#tesla-dashcam).

**Proposed, 2026-12-13.** This is a second capture source inside Telemetry Frame Mapper. A driver selects a short local window and gets a static scene they can inspect. The first useful result is a verified environment. A GPS route is optional. Generated chase footage, online processing and metric survey claims are outside the first release series.

[Release index](../releases/README.md) · [Research and test protocol](RESEARCH.md) · [Existing architecture](../ARCHITECTURE.md)

| Milestone | What a user should be able to do | What must remain unavailable |
|---|---|---|
| [v4.0](../releases/v4.0.md) | Use one interface built around the capture session. | Any Tesla feature or source choice. |
| [v4.1](../releases/v4.1.md) | A developer opens a validated snapshot from an existing scene. | Importing video, launching training or treating a cache as a standard splat. |
| [v4.2](../releases/v4.2.md) | Inspect local clips, telemetry, gaps and window eligibility. | Starting an unsupported solver or inventing missing telemetry. |
| [v4.3](../releases/v4.3.md) | Run a supported calibrated six-camera window, recover from interruption and open the result. | Automatic downloads, no-GPS claims, remote workers and publishing unverified scenes. |
| [v4.4](../releases/v4.4.md) | Scrub an offline route where available and generate from a separately qualified visual rig without GPS. | Uploads to providers, extrapolation through GPS gaps and unsupported measurements. |

## System boundaries

Reuse Projects, Sessions, Jobs, storage controls, reconstruction lineage and the viewer shell. The FastAPI backend owns inputs, jobs and artifacts. React consumes typed session-scoped endpoints. Use the existing SQLAlchemy database and Alembic upgrades. Keep Tesla libraries optional. The CLI and the existing DJI video → subtitles → EXIF → COLMAP path must still install and run without them.

```text
local selection → capture manifest → synchronized window
                         │                    ├─ verified six-camera rig + SEI → isolated Dashsplat worker
                         │                    └─ visual rig → COLMAP → qualified local trainer
                         │                                     ↓
                         └─ optional GPS → offline route    validated scene → shared viewer
                                                ↖ drive clock ↗
```

One adapter owns each producer's formats. A time-sliced Dashsplat tile set needs conversion. A visual trainer may already produce a compatible PLY. Both must pass the same validation and atomic publication checks. Keep the solver choice and loss of optional layers visible. A road-only preview can exercise format inspection. Final viewer acceptance requires sufficient standing geometry to check orientation and recognizable landmarks.

## Proposed data and API contract

These are design targets. The first owner of each record should commit a versioned schema, synthetic example and round-trip test before parallel UI work. Use the repo's generated API types when available. Return opaque IDs to clients. Store private paths and large frame tables locally, outside API responses.

| Record | Required fields and invariants |
|---|---|
| CaptureManifest | Schema version, session ID, immutable digest, groups and stream IDs. Each stream carries role, content digest, codec, dimensions, time base, presentation time index and explicit telemetry state. Timestamps in filenames do not establish UTC. |
| SyncReport | Window `[start_us,end_us)`, clock origin, per-camera PTS and native frame mapping, sequence evidence, measured offsets and residuals, missing intervals, supported solvers and reasons. A change to source bytes invalidates selection. |
| StageAttempt | ID, session, stage, attempt number, request revision, upstream receipt IDs, input fingerprint, runner and model versions, settings, timestamps, progress when measured, status, error code and redacted log handle. Preserve earlier attempts and events. |
| SceneReceipt | Version, producing attempt, capture and rig hashes, source frame convention, transform into viewer coordinates, scale source, snapshot time, selected range `[start_us,end_us)`, sync digest, immutable time-bound trajectory reference, omissions, Gaussian count, bytes, bounds, PLY SHA-256 and validator version. A route alone cannot set `geo_transform`. |
| RouteSample | Drive time in µs, source, validity and optional latitude/longitude in degrees, speed in m/s and heading in degrees. Store the estimated local pose separately with explicit axes and scale. |

Create a Tesla session with a new `POST /sessions/tesla` using an opaque selection ID. Mint that ID through a loopback-only selection flow scoped to configured local roots or an explicitly staged copy. Expire it, recheck ownership and prohibit arbitrary host paths. Leave `folder_path` null. The existing `/sessions/import` and upload completion paths start DJI ingest. Keep these paths separate.

The proposed routes below use `/sessions/{id}/tesla` as their base. Check source, permissions and artifact ownership on each access.

| Method and suffix | Request | Expected result |
|---|---|---|
| POST `/inspect` | Stored selection reference bound to this session | 202 and a job ID. No client-provided host path or shell command. |
| GET `/capture` | Optional clip or page cursor | 200 with inventory, clock status, gaps and current selection. |
| PATCH `/window` | Manifest digest, start and end µs | 200 with a SyncReport. Return 409 on changed input and 422 on invalid range. |
| GET `/pipeline` | Optional attempt cursor | 200 with capabilities, stage state, attempts and last good scene. No filesystem writes or job start. |
| POST `/plan` | Preset, solver, action and optional stage | 200 with proposed reuse, stale descendants, blockers, estimated cost and plan revision. No worker dispatch. |
| POST `/runs` | Confirmed revision and idempotency key | 202 and job ID. Replay of the same key and payload returns its job. Reusing a key with a changed payload returns 409. Conflicting active run or stale plan returns 409. Invalid or unsupported input returns 422 with a remedy. |
| GET `/route` | Time range | 200 with bounded valid segments, gaps and pose references, possibly empty. |
| GET `/scenes/{scene_id}/splat` | Session-bound published scene ID | 200 with the validated PLY only. Reject out-of-session and unpublished results. |

**Identity and recovery.** A stage attempt, queue entry, drone reconstruction and Tesla scene have different IDs. The current `GET /jobs/` lists reconstruction rows. Use a typed Tesla adapter for Jobs and the viewer. Poll `/jobs/queue/{job_id}` and request cancellation with `POST /jobs/queue/{job_id}/cancel` using the queue ID. Never substitute that ID into the DJI splat URL. Guard all job payloads and logs against private-field disclosure.

At this baseline, `enqueue()` opens a separate transaction and `cancel_job()` writes a terminal status before confirming process exit. Reserve a run and enqueue in one transaction or use a recoverable transactional outbox. Maintain exclusive ownership until all children exit. Reconcile abandoned reservations, pending entries and interrupted workers at startup before accepting another run.

**Access.** Keep original footage, sidecars and all scene versions outside `/processed`, which is mounted as static files. Exclude them from session archives and backup uploads by default. Never expose arbitrary paths, stack traces, raw runner logs, credentials or the full staged directory. Separate raw media, manifests, calibration, poses and generated geometry from exports and public share bundles. A scene may reveal the original location even if metadata is removed. Default to local use and no third-party requests, including maps, analytics, CDN and model services.

## Pipeline screen

Use the current project header, theme and controls. Show the source badge **Drone** or **Tesla Dashcam**. Keep Capture, Review, Reconstruct and Viewer within the existing navigation. Under Reconstruct show Tesla Pipeline only for Tesla sessions. Hide flight logs, footprints and mission planning there. Explain unavailable shared actions such as metric tools.

- **Header** shows drive name, selected span, detected cameras, preset, last result and actions to run, resume or open the last successful scene.
- **Calibration** lists each role, dimensions, coverage, solved or reused calibration, calibration version, offset and fit residual when measured. Use “Not measured” for unknown values. Show why a rig is invalid and offer Inspect calibration and Recalibrate when supported.
- **Stages** show status in text, start and elapsed time, measured progress, concise blocker and next action. Expand a row to inspect inputs, attempt history, warnings, logs, outputs and dependent work. Adapt upstream substeps to these rows. A combined step has no independent retry unless the adapter proves one.
- **Viewer** links pose time and actual clip time. Distinguish measured GPS, estimated local motion and the snapshot time. Panels lie on the scene and the route, and open below on narrow screens. Support keyboard control, visible focus and text announcements for changes without relying on color.

| Stage | Evidence for success | Rerun when |
|---|---|---|
| Inspect clips | Group and role inventory, immutable source fingerprints | Selected source changes |
| Sync and extract | Valid window, timestamp map and frame hashes | Window, bytes, timing or extraction settings change |
| Calibrate rig | Rig identity, fit report, per-camera compatibility | Sync output or calibration settings change |
| Estimate poses | Registered roles, trajectory and dropped spans | Sync or rig result changes |
| Prepare scene inputs | Verified masks, depth or an explicit skipped reason | Poses or relevant model configuration changes |
| Build static splat | Complete, bounded source artifact and producer receipt | Poses, scene inputs or trainer policy change |
| Publish to viewer | Verified scene receipt and committed version | Static output, snapshot time or converter changes |

Use **Not run**, **Queued**, **Running**, **Succeeded**, **Needs review**, **Failed**, **Canceled**, **Blocked**, **Stale** and **Skipped** as display states. Map existing queue terms explicitly. Keep cancellation pending until the worker stops. Review and blocked states explain what is needed. Stale is derived from changed dependencies. A skipped required step never counts as success.

**Retry failed stage** reuses validated predecessors. **Rerun stage** produces one fresh attempt. **Rerun from here** shows the affected chain before approval. **Cancel** signals only the active worker. Persist intent, enforce one active job per session and recheck revision before publishing. Recover an interrupted attempt without automatically repeating it. Keep previous results and mark older calibration clearly. Recalibration must reuse compatible extracted frames. A converter-only change must reuse geometry. Never discard calibration, masks, measurements or complete checkpoints to resolve a mismatch.

## Deferred work

A separate decision is required for long-drive drift correction, multiple passes, loop closure or animated actors. Evaluate repeat landmarks, tunnels and low light first. For 3D geographic context, start with appropriately licensed local assets and independent landmarks. Require well-spread anchors, horizontal and vertical holdout errors and a refusal for degenerate tracks. A straight GPS trace cannot establish full placement. A future provider layer needs separate terms, billing, attribution and network review, an explicit toggle and clear separation from generated exports. The short-drive workflow stays offline.
