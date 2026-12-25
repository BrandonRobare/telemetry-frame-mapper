# Inspecting a Dashsplat release

> **Note, 2026-12-24.** The owner decided that the app builds Tesla scenes with its own camera
> layout and Mac trainer, not with Dashsplat
> ([#1184](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1184),
> [#1187](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1187),
> [#1188](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1188)). The app's own scenes do not use
> this format. It applies only to the developer preview.

The [inspector](../../backend/services/tesla/scene.py) reads an existing physical release directory. Pass the directory created by [publish](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/run/stages.py), before the viewer's mutable symlink. A symlink as the selected directory is rejected. Keep the inventory local because filenames, poses and bounds can identify a drive.

The supported layout comes from [Dashsplat 56c652f](https://github.com/R44VC0RP/dashsplat/tree/56c652ff96df4667009f3e7e2bb30985e1963c2f). This pin identifies the code reviewed for the format. The files do not prove the producer revision. Verification so far uses synthetic data. Comparison against a private completed scene remains open.

| File | Meaning and checks |
| --- | --- |
| [drive.json](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/scene/export_drive.py) | Increasing front-camera seconds from zero. The inspector keeps ego positions in local east, north, up metres and yaw, pitch, roll in radians. Drive time is rounded to four decimal places. |
| [rig.json](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/viewer/src/scene/rig.ts) | The front camera's row-major 4×4 `T_ego_cam` maps OpenCV right, down, forward into ego forward, left, up. The rotation must be orthonormal and preserve handedness. |
| [map.json](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/run/growing.py) and `tiles/*.ply` | Each static tile has a unique ID, count and XYZ minimum then maximum. The inspector checks count and bounds against the rows. [Standing geometry](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/stitch/v2seed.py) uses layer `objects`. Road discs use `ground`. Both are in world coordinates. |
| [objects.json](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/movers/online_scene.py) and `objects/*.ply` | Optional moving tracks have timed positions and yaw. Each measured `file` and optional `predicted_file` has object-local bounds. The inventory labels them `mover` and `predicted`. Exclude both from static snapshots. |
| `ground/ground.json` | The optional atlas index is fingerprinted. Textures, sky, generated clips and RSB caches are never opened. A road-only inventory can test parsing but cannot demonstrate standing geometry. |

## Binary row layout

The [road writer](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/road/scene.py) and [mover writer](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/movers/model.py) use a single vertex element in binary little-endian PLY 1.0 with LF line endings. Every row contains exactly 24 float32 fields (96 bytes).

| Zero-based columns | Properties in order | Interpretation |
| --- | --- | --- |
| 0–5 | `x y z nx ny nz` | Centre and normal |
| 6–9 | `f_dc_0 f_dc_1 f_dc_2 opacity` | SH degree zero in RGB order and an opacity logit |
| 10–16 | `scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3` | Log scales and quaternion in wxyz order |
| 17–23 | `t_birth t_death e0 s1 e1 s2 e2` | Front-camera lifetime and visibility times. [Live](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/PLAN.md) includes birth and excludes death. The sentinel for open death and unused visibility slots is `1e9`. |

## Bounds and reuse

Call `inspect_scene(root)` to obtain a frozen inventory. The inspector limits each JSON file to 16 MiB and each trajectory to 200,000 samples. It allows 4,096 referenced PLY files, 10 million rows per file and 100 million rows overall. Header order, declared count and exact byte length are checked before reading the payload in blocks of at most 16,384 rows. Every inspected file has a byte count and SHA-256 digest including the header.

Consume `inventory.iter_rows(tile)` to exhaustion so the digest check runs. Call `inventory.verify_unchanged()` before publishing derived output. Discard staged results if either check fails. The inspector writes nothing and performs no coordinate conversion. The strict TFM reader still requires 17 fields for SH0.

## Static snapshot

Call [`build_snapshot(inventory, time_s, output_dir)`](../../backend/services/tesla/snapshot.py) with a fresh directory name under an existing parent outside the release. Use front-camera seconds from zero through `inventory.duration_s`. The converter selects `t_birth <= time_s < t_death` from standing tiles and road discs, without visibility fades. A ground-only preview or an instant with no live geometry raises `UnsupportedSceneError`. Moving and predicted scans, atlas textures and sky are omitted.

One +90° X rotation maps east, north, up to viewer X, Z, −Y. The converter rotates centres and left-multiplies normalized wxyz orientations. It preserves SH0, log scales and opacity logits. Front-camera poses use the same rotation after applying the ego yaw, pitch, roll rotation (`Rz Ry Rx`) and `T_ego_cam`. The output is already in viewer coordinates. Local metres provide no geographic or survey calibration.

The default `SnapshotLimits` allow one million live rows and 128 MiB across both output files. The inspector's camera sample ceiling still applies. A true result from the optional `cancelled` callback raises `InterruptedError`. The converter verifies the complete 17-field PLY against the expected bytes and rechecks the inputs before publishing the directory.

- `snapshot.ply` holds only the selected instant.
- `receipt.json` records the PLY digest, size, selected count, total input rows across all layers, bounds, rotation, cameras, exclusions and atlas availability. `source_sha256` hashes the concatenated binary SHA-256 digests in inventory order, manifests then tiles. Keep both files private.

Use the [local inspection guide](INSPECT.md) to open the snapshot and compare it with the source.

## Synthetic checks

The [fixture builder](../../tests/backend/test_tesla_scene.py) creates adjacent standing tiles and a magenta mover. At one second, the red, green and blue markers lie east, north and above the white origin. The front camera moves east. Run the offline checks from the repository root.

```sh
uv run --no-sync pytest -q tests/backend/test_tesla_scene.py tests/backend/test_tesla_snapshot.py tests/backend/test_ply_io.py
```
