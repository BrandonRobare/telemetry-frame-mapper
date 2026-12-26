# macOS application bundle workflow

This is how the Mac app is built, for Apple silicon only. Releases carry the result as `macos-arm64-bundle.zip`, built by CI with the same scripts. It is not signed with a developer certificate or notarized, so macOS warns before opening it: see [Ways to install](INSTALL.md#ways-to-install).

## Build prerequisites

Build on an arm64 Mac with Python 3.12–3.13, macOS 14 or newer, [uv](https://docs.astral.sh/uv/),
Node.js 22 LTS (>=22.12), and the optional external tools described in [INSTALL.md](INSTALL.md).
See the authoritative [supported macOS floor](INSTALL.md#supported-macos-floor) in INSTALL.md —
everything outside that floor still runs, minus native splat training. The application dependencies
remain local: install ffmpeg and ExifTool for CLI geotagging, and COLMAP for reconstruction.

## Build and validate

From the repository root:

```bash
uv sync --frozen --python 3.12 --group backend --group reconstruction --group splat-metal --group desktop-package
(
  cd frontend
  npm ci
  npm run build
)
uv run --frozen --no-sync bash packaging/macos/build.sh
uv run --frozen --no-sync bash packaging/macos/smoke.sh
```

The build first replaces the OpenCV package in `.venv` with one compiled from source without FFmpeg,
because the ready-made package brings in GPL video libraries. This needs Xcode's command line tools and
takes a few minutes the first time; uv keeps the result. The smoke script fails if those libraries are in
the bundle, or if the compiled OpenCV needs a newer macOS than 14.

The build emits `dist/Telemetry Frame Mapper.app`. The smoke script launches the bundle with a fresh temporary `HOME`, waits for `http://127.0.0.1:8000/health`, verifies its writable data paths under `~/Library/Application Support/Telemetry Frame Mapper`, and confirms the generated SQLite database is at the current Alembic head. It removes the temporary data directory and stops the app on exit.

`splat-metal` pins `msplat==1.1.4` only for arm64 macOS and Python 3.12–3.13. Other platforms never install it. If that young, single-maintainer dependency becomes unavailable, omit the group: reconstruction continues with the supported `colmap_only` result instead of making the base application depend on it.

On a supported Mac the app selects msplat automatically; there is no backend setting. Metal progress is synchronized before it reaches the UI, and cancellation writes a partial PLY plus a native `.checkpoint.msplat` file so the job can terminate as cancelled without masquerading as `colmap_only` success.

Metal splat training is experimental. Finite output is gated on a physical Apple M5 only. Metal met the quality thresholds against an RTX 3050 Ti in the [held-out comparison](benchmarks/cuda-metal-heldout-parity.md#result-2026-12-24-pass), on one public scene with a short training run. Other scenes, presets and Apple chips have not been compared. Omit `splat-metal` when a production workflow requires the supported `colmap_only` fallback.

`build/` and `dist/` are local artifacts and are not committed. The required arm64 macOS CI job installs msplat, runs a native training/cancellation smoke, bundles it into the application, and executes the packaged startup smoke.
