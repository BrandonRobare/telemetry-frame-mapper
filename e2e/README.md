# Browser tests for the Docker image

Run from the repository root with Docker running and Node 22.12 or later. The image includes the built frontend and production API. Rebuild after changing either one.

```sh
docker build -t telemetry-frame-mapper:ci .
cd e2e
npm ci
npm audit --audit-level=moderate
npx --no-install playwright install --with-deps chromium
npm test
```

On macOS, `npx --no-install playwright install chromium --only-shell` is enough for headless runs. To run one journey, use `npm test -- smoke.spec.ts` or `npm test -- export.spec.ts`. TypeScript checks run first.

Each spec creates a new container from the local tag. The only published port binds to a random port on `127.0.0.1`. A read-only mount supplies the test configuration and tools. The container generates four synthetic JPEGs with GPS metadata. Playwright copies them out and submits them through the browser's real folder input. External map tile requests are blocked.

- **Smoke.** A cold start requests nothing from another host. Check four map polygons and a persisted review flag. Start a reconstruction, open the preview in Chromium with software WebGL, then open a share link, look at its page, download the scene and revoke the link. Reloading the shared page must return HTTP 410 from the share API.
- **View.** At 375 and 1280 px, open a reconstructed scene, switch between Scene, Map and Side by side and check the splat downloads once. Then measure a distance with the keyboard only, save it, reload, find it and delete it.
- **Navigation.** At 375, 768, 1280 and 1440 px, open every place, section and screen, and check the navigation controls stay on screen without overlapping. Repeat the walk by keyboard.
- **Look.** Open every screen at 1440, 1024 and 390 px, dark and light, on the phone also in a low window. Nothing may scroll sideways, no text may be under 13 px, cut off, overlapping, out of reach or weaker than 4.5 to 1, and no control too small. The smoke test measures the shared page and the Tesla journey the screens of a drive in the same way (`look.ts`).
- **Pictures.** With 60 sessions, Projects gets the pictures near the window and no others until it is scrolled. At 1440 × 900 pictures fill at least half of Overview and of Projects.
- **Export.** Create a target area and run coverage through the API. Open the HTML report and read the downloaded WebODM archive and frame GeoJSON. Fetch each available download link and check its HTTP status, media type and contents, including the report JSON, LAS, footprint and coverage files. The fixture provides no optional mesh or orthomosaic.
- **Tesla.** The container writes ten made-up ten-second clips with telemetry and runs the real FFmpeg. Import the folder, measure two drives and save a window of each. Check that a computer without msplat cannot build, then build, cancel, build again and open the scene. Reload it, list the builds under Activity, and follow a route with a gap and a drive without GPS. Repeat the controls at 375 px by keyboard. Export and remote runs are refused, and a session can have no share link. This container alone treats requests as coming from the computer itself, and replaces the computer check and the scene build with stand-ins (`fixtures/tesla.py`). It does not qualify the solver or the trainer.

The in-container launcher supplies a deterministic COLMAP text model and replaces the GPU training backend with a small PLY writer. JPEG ingestion uses Pillow. FFmpeg and ExifTool shims answer version probes and fail unexpected operations. The production queue, reconstruction orchestration, preview pruning, exports and sharing endpoints run normally. This suite does not qualify photogrammetry or accelerator performance.

## Diagnosing failures

Playwright saves failure traces and screenshots under `e2e/test-results/`. From `e2e/`, run `npx --no-install playwright show-trace test-results/<test-directory>/trace.zip`. Traces contain synthetic captures and short-lived share URLs. Keep them out of commits.

Teardown removes only the container created for the current test, including on timeout. A four-minute process alarm and Docker's automatic removal also limit the lifetime after a killed worker. To check for leftovers, run `docker ps --filter name=tfm-e2e-`. Re-run the failed spec to get a fresh database and signing key.

The CI Docker job runs the suite on main, nightly, release verification and pull requests carrying `run-e2e`. Failure artifacts are retained for seven days.
