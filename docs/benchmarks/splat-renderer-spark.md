# Spark as the splat renderer

Issue: [#1135](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1135). Measured 2026-12-24 on one Mac. No shipped code changed.

## Decision: wait

Stay on `@mkkellogg/gaussian-splats-3d` for now. Switch to Spark once a phone run and one real Tesla scene pass.

On the Mac, Spark loaded large scenes about four to six times faster, used about half the memory or less, kept the same orientation and colour, and recorded video the same way. Its frame rate was lower on every scene but the largest (still above 60 fps up to 1M). It adds about 880 kB of compressed JavaScript and draws some of the app's overlays wrongly until they are changed. The issue asks for a phone comparison, and nothing here says how either renderer behaves on one.

Until then, [#1136](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1136) can go ahead if it keeps the renderer behind `plyViewer.ts`.

## Measurements

Times, rates and memory are the median of three runs, with the range in brackets. "1M" and "3M" are **synthetic** scenes: the public drone scene copied side by side.

| Measure | Current (0.4.7) | Spark (2.4.0) |
|---|---|---|
| **Load until the picture is final, ms** | | |
| Tesla fixture, 4 splats | 141 (135–141) | 93 (88–98) |
| Surfaces, 17,000 | 178 (166–193) | 103 (103–110) |
| Drone, 24,600 | 196 (179–209) | 114 (109–114) |
| 1M | 1,136 (1,127–1,136) | 280 (279–282) |
| 3M | 3,646 (3,518–3,671) | 588 (582–605) |
| **Frames per second on a fixed orbit, uncapped** | | |
| Tesla fixture | 2,800 (1,585–2,829) | 2,357 (1,778–2,388) |
| Surfaces | 1,173 (1,172–1,177) | 822 (821–824) |
| Drone | 421 (421–438) | 293 (290–297) |
| 1M | 93 (88–93) | 85 (84–85) |
| 3M | 35 (34–35) | 38 (38–39) |
| **Picture correct again after a camera jump, ms** | | |
| Drone / 1M / 3M | 84 / 149 / 348 | 33 / 82 / 160 |
| **Memory added by the loaded scene, MB** | | |
| Drone, steady | 567 (563–569) | 212 (212–220) |
| 1M, steady and peak | 1,414 and 1,656 | 767 and 913 |
| 3M, steady and peak | 2,891 and 3,239 | 1,181 and 1,865 |
| **Ten load and dispose cycles in one page** | | |
| Live WebGL contexts and canvases left | 0 | 0 |
| Drone, MB after cycle 1 → 10 | 298 → 329 | 321 → 488 |
| 1M, MB after cycle 1 → 10 | 686 → 1,004 (flat from cycle 3) | 737 → 872 (still rising) |
| Drone, 40 cycles | 297 → 422 | 322 → 1,036 (about 18 MB each, no plateau) |
| **Orientation and colour** | | |
| Orientation and handedness against the landmarks | correct | correct, camera matrices identical |
| Landmark colours | match, except one Tesla marker (below) | match |
| Mean pixel difference between the two, of 255 | reference | Tesla 0.02, surfaces 0.33, drone 4.1, second drone 5.7 |
| Same, with blur, sort order and colour terms matched | reference | surfaces 0.26, drone 3.0, second drone 4.3 |
| **Clicks on known points** | | |
| Supported way to get a 3D point | none used; the app asks the server | `THREE.Raycaster` on the `SplatMesh` |
| Surfaces scene, 66 clicks: found | server 66 (library's internal focus ray: 45) | 45 |
| Median error of those found, by surface | server under 1 mm (internal ray: 6–7 cm) | 4–9 mm |
| Worst error | server 1.5 m | 3.2 m (went through the wall) |
| Tesla landmarks, 8 clicks | server found none; flat plane 2.5 m median; internal ray 68 mm | found 8, 37 mm median |
| Time per click, 1M / 3M | not measured | 22 ms / 66 ms, on the main thread |
| **Recording** (`captureStream` and `MediaRecorder`, 3 runs × 3 scenes) | MP4, no black frame | MP4, no black frame |
| **Added JavaScript**, three.js excluded, minified / gzip | 293 kB / 69 kB | 2,747 kB / 952 kB |
| **Needs** `'wasm-unsafe-eval'` and `worker-src blob:` | yes, both | yes, both |
| `eval`, SharedArrayBuffer, network requests | none needed, none made | none needed, none made |
| Licence | MIT | MIT |
| Last release | January 2025 | October 2026 (four since September) |

### Overlays

Each kind of object the app draws was placed in front of a splat wall, behind it and below the ground.

| Overlay | Current, drone view | Current, Tesla view | Spark, unchanged |
|---|---|---|---|
| Measurement line and dots | always on top | hidden correctly | hidden correctly |
| Area fill, coverage boxes, class points | always on top | never visible over splats | hidden behind the wall, **wrongly visible below ground** |
| Labels (meant to stay on top) | on top | never visible over splats | **hidden behind the wall** |
| Tesla camera path | on top | **never visible over splats** | **never visible over splats** |
| Tesla direction arrow | on top | correct | correct |

In Spark, `renderOrder = 1` put the label back on top, and `depthWrite: true` made the path hide and show correctly. No fix was tried for the see-through overlays; splats write no depth, so they will need a different answer. The Tesla view today draws only the path and arrow, and its test fixture has no ground, which is why the hidden path has not shown up there.

### Level of detail

`lod: true` builds the levels in the browser after download.

| Scene | Load, ms | Frames per second | Steady MB |
|---|---|---|---|
| 1M, no levels | 280 | 85 | 767 |
| 1M, levels | 1,753 | 68 | 1,327 |
| 3M, no levels | 588 | 38 | 1,181 |
| 3M, levels, default budget of 2.5M drawn | 5,354 | 27 | 2,513 |
| 3M, levels, budget of 1M drawn | 4,794 | 71 | 1,641 |

It only paid off with a smaller budget, at the cost of load time and memory. How the reduced picture looks was not compared. Streaming from pre-built `.rad` files was not tried: the builder needs a Rust toolchain.

### Full scenes

The app opens the preview file, which by default keeps 10% of the splats. Every scene here was loaded whole. Both renderers opened the full drone splat and the synthetic 3M scene on the Mac, so neither needs the preview there. At 3M the current viewer added 2.9 GB of memory and Spark 1.2 GB. Whether a phone can open a full scene is part of the phone check.

## What surprised

- The current viewer draws only the flat colour of each splat (the app does not ask for spherical harmonics). Spark draws all of them by default. This changed little on the drone scene and nothing in frame rate.
- In the Tesla overview, the current viewer draws the green marker at about half brightness, as a thin sliver, although it has the same shape and opacity as the white one. Spark draws both alike. Spark also needs neither of the two shader and draw-range patches in `teslaScene.ts`.
- The current library's `dispose()` rejects when its container is not a direct child of `<body>`, which is how the app mounts it. The app ignores the rejection. No context was left alive.
- Spark's memory growth levelled off near 500 MB over 15 loads when one renderer was kept and only the mesh was replaced (one run: 468 MB after the first, 506 MB after the last). With a new renderer each time it went from 328 to 577 MB and kept rising. A switch should do that.

## Limits

- **Phone: not tested.** A small emulated window would not be a phone test and none was run.
- **Real Tesla scene: not tried.** None was available. The Tesla results come from the four-splat test fixture.
- One machine, one browser engine (Chromium). No Safari or Firefox.
- The server click figures come from calling the same Python function the API uses, with a made-up map transform. The fixtures are flat, regular and sparse, which favours the server's method and leaves gaps a ray can pass through. On the real drone scene, 80 of 81 Spark clicks found a surface, but there is no ground truth for how close.
- Recording repeated the steps of `useFlythrough.ts` in the trial page; the React hook itself was not run.
- Frame rate is the render cost on a fast laptop, not what a 60 or 120 Hz screen shows. Spark sorts in the background: at 3M it re-sorted about 8 times a second against 17.
- The machine was shared, with a load average between 1.3 and 4.2 during the timed runs.

## How it was measured

MacBook Pro (Mac17,2), Apple M5, 32 GB, macOS 27.3. Chrome for Testing 161.0.8219.4 from Playwright 1.66.1, headless with `--use-angle=metal --enable-gpu`; `WEBGL_debug_renderer_info` reported `ANGLE (Apple, ANGLE Metal Renderer: Apple M5)`. three 0.186.0 for both. Canvas 1280×720 at pixel ratio 2; overlays at ratio 1.

A small trial page outside the repository loaded the same PLY with either engine. The current engine was the app's own `plyViewer.ts` (and `teslaScene.ts` for the Tesla fixture). Spark used `SparkRenderer`, `SplatMesh` and default settings. Both had the same camera (50° field of view), and files came from a loopback server, with every other request blocked.

- **Scenes.** The public CC0 [Aukerman](metal-quick-preset.md) drone splat (spherical harmonics degree 1), trained once with Metal and once with CUDA. The Tesla fixture from `build_scene` in [`test_tesla_scene.py`](../../tests/backend/test_tesla_scene.py), converted by [`snapshot.py`](../../backend/services/tesla/snapshot.py). A surfaces scene made the same way: 10 m of flat ground, a roof 2 m up and a wall, Gaussians 5 cm wide on an 8 cm grid. The 1M and 3M files are 41 and 122 copies of the Metal drone splat.
- **Load.** From the call until the first frame equal to the one still shown 2.5 s after the last change.
- **Frames per second.** One orbit in 5 s, rendering without `requestAnimationFrame` and reading back one pixel after each frame so the GPU had to finish. Rates far above the display's refresh show there was no cap. The page stayed visible.
- **Memory.** macOS physical footprint of all browser processes, less the empty page. Sampled about every 100 ms for the peak. A fresh browser for each run. Peaks are the least certain figures here. A separate check run gave load times, frame rates and steady memory close to the table, but peaks of 1,291 MB for Spark at 1M and 3,616 MB for the current viewer at 3M.
- **Clicks.** Project a known point to the screen, click it, and measure from the returned point to the known one. "Server" is `SplatSurface.first_hit` in [`surface_heights.py`](../../backend/services/surface_heights.py).

### Phone check still to do

1. Build the same two-engine page and serve it on a trusted local network, with public or synthetic scenes only.
2. On an iPhone and, if possible, an Android phone, open the drone and 1M scenes in both engines, three times each.
3. Record load time, frame rate on the same orbit, whether a flythrough records, and any reload, crash or black canvas. Use remote debugging for the console.
4. Orbit and pinch by hand, send the page to the background and return, and load several scenes in a row.

## What a switch would involve

| Piece | Size |
|---|---|
| [`plyViewer.ts`](../../frontend/src/features/splat/plyViewer.ts): mount, dispose, overlays; keep one renderer | medium |
| Orbit controls and click-to-focus, which the current library provides | medium |
| Overlay depth and order in [`sceneLayers.ts`](../../frontend/src/features/splat/sceneLayers.ts) and [`teslaScene.ts`](../../frontend/src/features/splat/teslaScene.ts) | small |
| Delete `prepareSnapshotMesh` and the library's type declarations | small |
| Viewer tests and mocks; re-check the pixel thresholds in the Tesla browser check | medium |
| Package files, build config, architecture notes | small |

Gained: a maintained library, faster loads, less memory, spherical harmonics, a click ray, depth for solid overlays in drone scenes, and level of detail if wanted. Lost or to be rebuilt: the built-in controls, click-to-focus and loading spinner, and about 880 kB more to download. The app passes `streamView` to the current library; how the two look while a file is still arriving was not compared. Surface clicks should stay on the server: it found all 66 points in the surfaces scene. It found none of the Tesla landmarks, which stand alone with no surface around them.

## What would change the decision

- **Switch** if the phone run loads and orbits the 1M scene at least as well as the current viewer and records, and a real Tesla scene looks right.
- **Stay** if Spark fails on the phone, or the download size matters more than load time and memory.
- Open Spark issues to re-check first: iOS stalls in streamed loading ([#519](https://github.com/sparkjsdev/spark/issues/519), [#481](https://github.com/sparkjsdev/spark/issues/481)), stutter after sorting on Apple Silicon Chrome ([#407](https://github.com/sparkjsdev/spark/issues/407), not measured here), draw order against other objects ([#182](https://github.com/sparkjsdev/spark/issues/182)), click ray speed and accuracy ([#468](https://github.com/sparkjsdev/spark/issues/468)), and unverified dependency scan findings ([#530](https://github.com/sparkjsdev/spark/issues/530)).
