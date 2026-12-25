# Review a static TeslaCam scene locally

> **Note, 2026-12-24.** The owner decided that the app builds Tesla scenes with its own camera
> layout and Mac trainer, not with Dashsplat
> ([#1184](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1184),
> [#1187](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1187),
> [#1188](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1188)). This developer tool is not how the
> app's own scenes are built or opened.

This developer tool opens one front-camera instant from a completed [Dashsplat release](SCENE_FORMAT.md) using the same PLY loader as the DJI viewer. It targets the layout at `56c652f`. It cannot import MP4s, train a model or play moving traffic. No database or running app is needed.

## Build and try the fixture

From the repository root, use Node 22.12 or later, uv and Python 3.12. The separate build goes to `frontend/dist-tesla`. The normal application build has no inspector page.

```sh
uv sync --frozen --python 3.12 --group backend --group reconstruction --group dev
npm ci --prefix frontend
npm --prefix frontend run build -- --config vite.tesla.config.ts

review=$(mktemp -d)
uv run --no-sync python -c 'import sys; from pathlib import Path; from tests.backend.test_tesla_scene import build_scene; build_scene(Path(sys.argv[1]))' "$review"
uv run --no-sync python -m scripts.inspect_tesla_scene "$review/progress-1" --time 1 --output "$review/snapshot"
```

Open the printed loopback URL in a WebGL 2 browser. Keep the terminal open. At one second the fixture has four live splats out of five input rows. In **Overview**, look for a white origin, red to the right, green to the left and blue above it. The magenta mover is excluded. The amber arrow points east along the camera path. Toggle **Camera path** to hide both the line and arrow.

In **Front camera** on a landscape display, the nearer white marker appears left of the farther red marker. The view uses the recorded camera pose with a viewer field of view. Lens distortion and source pixel alignment are outside this check. Switch back to **Overview**, reload and confirm the overlay returns once. Close the page and press Ctrl+C to stop serving. The output stays on disk.

## Repeat the synthetic browser check

Use the Python environment and separate viewer build from the first section. Install the locked browser tools once. This opt-in check runs independently of the Docker tests.

```sh
npm ci --prefix e2e
(cd e2e && npx playwright install chromium --only-shell)
uv run --no-sync python -m scripts.check_tesla_viewer
```

The command accepts no source path. It generates the tiny fixture in a temporary directory, starts local inspectors and opens them in headless Chromium with software WebGL. The check compares the bytes Chromium receives against each receipt and reads the rendered pixels. Expect these visible static markers with the path hidden.

| Front-camera seconds | Markers |
| --- | --- |
| 0 | White and red |
| 0.25 | White, red and blue |
| 0.5 and 1 | White, red, blue and green |
| 1.5 and 2 | White, red and blue |

The check also verifies eastward camera motion, near and far ordering, overlay controls and a narrow-screen reload. It prints the served viewer script digest and converter version. A mismatch exits with an error. The servers stop and temporary files are removed on exit. Rebuild the inspector after editing the viewer. A successful synthetic run leaves the private scene review open.

## Review an existing private scene

Use an immutable physical release folder. Choose a new output name under an existing directory outside the release. Supply seconds from the start of the front camera.

```sh
uv run --no-sync python -m scripts.inspect_tesla_scene "$release" --time "$seconds" --output "$new_output"
```

The server keeps four resources in memory on `127.0.0.1` for this run. They are the page, its script, a limited camera manifest and the verified snapshot. The source directory and full receipt have no route. Local programs can still request the scene. Keep the computer trusted, avoid port forwarding and keep coordinates, screenshots, paths, receipts and PLYs private.

1. Compare the served PLY with the digest printed at startup and in `receipt.json`. In a second terminal, set `url` to the printed URL including the trailing slash and run `curl -fsS "${url}snapshot.ply" | shasum -a 256`.
2. Compare **Front camera** to Dashsplat **Live** at the same time. Check the direction of travel, near and far ordering, and three identifiable static landmarks against the original views. Stitched mode selects different lifetimes. Expect differences from missing fades, moving and predicted scans, sky and atlas textures. Ground discs can remain.
3. Record the revision, converter version, elapsed time, peak memory, counts, bounds, exclusions and verdict privately. Share only sanitized aggregate results. Hold compatibility approval if a landmark is mirrored or missing, the path is reversed or the missing layers obscure essential geometry. The synthetic fixture alone cannot qualify a real scene.

## Limits and recovery

The preview uses local metres. It exposes no map, elevation or measurement tools. Keep the default one-million-row and 128 MiB output limits. A cache, a road atlas alone or an instant with no live standing geometry cannot produce this preview.

A rejected input or failed conversion leaves earlier outputs in place. If serving fails after conversion, retain the validated directory and choose another fresh path for the next run. Stop the server before rebuilding. To return to DJI work, open the normal application. There is no migration to undo.

Run the focused checks after a change to the scene format or viewer dependency.

```sh
uv run --no-sync pytest -q tests/backend/test_tesla_viewer.py tests/backend/test_tesla_snapshot.py tests/backend/test_tesla_scene.py tests/backend/test_ply_io.py
npm --prefix frontend test -- teslaScene TeslaSceneInspector SplatViewerTab
```
