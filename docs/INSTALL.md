# Installation

## Ways to install

These are the only ones. The files are on the
[releases page](https://github.com/BrandonRobare/telemetry-frame-mapper/releases/latest).

| Route | What you download | What it cannot do | Warning you will see |
|---|---|---|---|
| **Source checkout** (macOS, Linux, Windows): [below](#1-source-checkout) | The repository, with `git` | Nothing is left out; GPU training and semantic labels need extra steps | None |
| **Mac app** (Apple silicon, macOS 14+) | `macos-arm64-bundle.zip` | Geotag frames, semantic labels | macOS refuses to open it, because it is not signed by a registered developer or checked by Apple. Allow it with **Open Anyway** in System Settings, **Privacy & Security** ([Apple's steps](https://support.apple.com/en-us/102445)) |
| **Windows app** (64-bit) | `windows-x64-bundle.zip`: unzip it and run `Telemetry Frame Mapper.exe`. There is no setup program | Geotag frames, train splats, semantic labels | SmartScreen may say it does not recognise the app; **More info**, then **Run anyway**. Smart App Control can block it outright |
| **Docker** (CPU only) | The repository; you [build the image](../README.md#docker) yourself | Train splats, use a GPU, choose Tesla recordings | None, but by default it refuses to start until you turn on a PIN |

`macos-arm64-bundle.zip.sha256` is the checksum of the Mac file. `frontend-dist.zip` is only the built
web pages, not an app. The apps do not contain FFmpeg, ExifTool or COLMAP programs: see
[External binaries](#2-external-binaries). The warnings are from Apple's and Microsoft's documentation;
nobody has recorded them for these files.

**What was tried.** On 2026-12-25, on an Apple silicon Mac with a fresh clone and an empty home folder:
the commands under [Source checkout](#1-source-checkout),
[Metal splat training](#metal-splat-training-macos), [Frontend](#3-frontend) and [Run it](#4-run-it).
CI builds and starts the Docker image and both apps. **Untested:** the `winget`, `apt` and `brew`
lines, every PowerShell command, and opening the downloaded apps on a computer that never had them.

## What you need

What you need depends on how much of the pipeline you use:

| You want to… | You need |
|---|---|
| Geotag video frames (CLI only) | Python 3.11+, `ffmpeg`, `exiftool` |
| Use the web app (map, review, plan, export) | Any of the routes above; + `uv` and Node 22 LTS (>=22.12) for the source frontend |
| Run 3D reconstruction | + COLMAP on PATH |
| Train gaussian splats / render server-side | + NVIDIA GPU (4 GB+ VRAM), CUDA toolkit, torch + gsplat (see [SETUP.md](SETUP.md)) |

**Hardware guidance:** any modern machine handles the CLI and web app. COLMAP benefits from a GPU but runs CPU-only (slowly). Splat training requires an NVIDIA GPU; 4 GB VRAM works with the `quick` preset and capped scene sizes, 8 GB+ is comfortable for `full`. 16 GB system RAM recommended when training (frame cache).

## 1. Source checkout

You need `git` and [uv](https://docs.astral.sh/uv/getting-started/installation/), which also fetches Python.

```bash
git clone https://github.com/BrandonRobare/telemetry-frame-mapper.git
cd telemetry-frame-mapper
```

Then one of these:

```bash
# Only the command-line tools, drone-video-geotagger and dvg-pipeline
uv tool install .

# The web app, and everything for development
uv sync --group backend --group dev
```

`uv tool install .` installs a package that holds only the command-line tools. The backend,
migrations, config and frontend stay in the checkout. Verify the source checkout with
`uv run --no-sync drone-video-geotagger --help` and `uv run --no-sync pytest` (all tests should pass
without any external binaries installed).

To build the apps yourself, see [MACOS-BUNDLE.md](MACOS-BUNDLE.md) and
[WINDOWS-INSTALLER.md](WINDOWS-INSTALLER.md).

### Metal splat training (macOS)

Apple-Silicon splat training is optional and requires macOS 14+, Python 3.12–3.13, and the platform-scoped dependency group:

```bash
uv sync --frozen --python 3.12 --group backend --group reconstruction --group splat-metal
```

Without `--python 3.12`, `uv` may pick a newer Python, and then leaves msplat out without a message.

The group pins `msplat==1.1.4`; its marker prevents installation on non-arm64 macOS, Linux, Windows, and unsupported Python versions. If the young, single-maintainer project becomes unavailable or incompatible, omit `splat-metal`: the application remains usable and reconstruction completes as `colmap_only`. CUDA users continue to follow the separate manual torch/gsplat procedure above.

**Metal support.** Native Metal splat training is experimental. Finite output is gated on a physical Apple M5 only. Metal met the quality thresholds against an RTX 3050 Ti in the [held-out comparison](benchmarks/cuda-metal-heldout-parity.md#result-2026-12-24-pass), on one public scene with a short training run. Other scenes, presets and Apple chips have not been compared. Use the supported `colmap_only` result for production work.

## 2. External binaries

The CLI shells out to `ffmpeg` and `exiftool`; reconstruction shells out to `colmap`. Each must be on `PATH` (the CLI also accepts `--ffmpeg` / `--exiftool` paths explicitly).

### Windows

```powershell
winget install Gyan.FFmpeg
winget install OliverBetz.ExifTool
```

- If you install ffmpeg manually (e.g. to `C:\ffmpeg`), add `C:\ffmpeg\bin` to PATH.
- winget installs ExifTool to `%LOCALAPPDATA%\Programs\ExifTool` and registers it on PATH; open a new terminal afterwards.
- **COLMAP:** download the Windows release zip from [github.com/colmap/colmap/releases](https://github.com/colmap/colmap/releases) (pick the CUDA build if you have an NVIDIA GPU), extract (e.g. to `C:\colmap`), and add its `bin` folder to PATH.

### Linux (Debian/Ubuntu)

```bash
sudo apt install ffmpeg libimage-exiftool-perl colmap
```

(The distro `colmap` package is CPU-only on some releases; build from source or use the flatpak for CUDA support.)

### macOS

```bash
brew install ffmpeg exiftool colmap
```

Verify all three:

```bash
ffmpeg -version
exiftool -ver
colmap -h
```

#### Supported macOS floor

The v4.0 macOS bundle runs on **Apple Silicon (arm64) Macs running
macOS 14 or later**, and building it needs **Python 3.12 or 3.13** (#818). This is the single authoritative statement;
`docs/MACOS-BUNDLE.md` references it instead of restating a version.

- Everything except native splat training works outside that floor too: the CLI, import, review,
  coverage, mission planning, COLMAP reconstruction (any supported OS), exports, and CPU semantic
  segmentation run wherever the base app runs, and reconstruction `colmap_only` output is fully
  supported on every platform.
- Native Apple-Silicon splat training (`splat-metal`, `msplat==1.1.4`) requires **arm64 + macOS 14+
  + Python 3.12/3.13**, because msplat publishes `macosx_14_0_arm64` wheels for cp312/cp313 only.
  On Python 3.11 or 3.14, or on Intel, the group cannot install; the app still runs and completes
  reconstructions as `colmap_only`.
- Intel Macs and x86 Windows/Linux are out of scope for Metal training; CUDA training on NVIDIA
  hosts remains a separate manual setup.

See [PLATFORM-MATRIX.md](PLATFORM-MATRIX.md) for the one-table capability matrix (#791).

### Tesla Dashcam

What each step needs:

| Step | Needs |
|---|---|
| Choose and inspect clips | A folder listed in `tesla.media_roots` in `config.yaml`, and `ffprobe` (comes with `ffmpeg`) |
| Measure timing, route pictures | `ffmpeg` |
| Build a 3D scene | Mac with Apple silicon, the [`splat-metal` group](#metal-splat-training-macos), `ffmpeg`, COLMAP, 16 GB memory and 10 GB free disk for `data_dir` |

```yaml
tesla:
  media_roots:
    - /path/to/folder-that-holds-TeslaCam
```

On a Mac: `brew install ffmpeg colmap`. COLMAP must have `rig_configurator` and `global_mapper`;
4.2.1 is the version tried. The app says which command or option is missing. No model
download or NVIDIA GPU is needed for scenes.

Recordings can only be chosen on the computer that runs the app, opened as `localhost`. A 22-second
window took about 15 minutes on one M5 Mac. What works on which system is in
[PLATFORM-MATRIX.md](PLATFORM-MATRIX.md#tesla-dashcam).

## 3. Frontend

```bash
cd frontend
npm install
VITE_API_URL=http://localhost:8000 npm run dev      # http://localhost:5173
```

In PowerShell, run `$env:VITE_API_URL = "http://localhost:8000"` first, then `npm run dev`.

Requires Node 22 LTS (>=22.12; Vite 8 declares `^20.19.0 || >=22.12.0` — CI and the Docker image run 22). `VITE_API_URL` is the address of the backend; without it the pages load but stay empty. `./dev.sh` (macOS, Linux) and `dev.bat` (Windows), in the repo root, install the packages and start both parts.

## 4. Run it

From the **repo root** (paths in `config.yaml` resolve relative to it):

```bash
uv run --no-sync python -m backend    # one API process: http://localhost:8000, docs: /docs
```

First run creates `drone_mapping.db` in `data_dir`, which is `data/` by default. SQLite is the only supported database backend; set `DATABASE_URL=sqlite:///path/to/drone_mapping.db` to choose a different file, which always wins.

Versions up to 3.2.0 ignored `data_dir` and kept the database in `data/` beside the app. If one is still there, the app keeps using it and logs a warning, even if `data_dir` is set to another folder that also holds a database. To move it, stop the app and move `drone_mapping.db` into `data_dir`. Changing `data_dir` later does not move the database either.

A `config.yaml` with a wrong type of value stops the app at startup with a message that names the setting. Unknown settings are ignored, blank ones use their default, and a number may be in quotes.

Optional mission parameters (camera FOV, overlap targets, CRS, directories) live in [config.yaml](../config.yaml).

`tesla.media_roots` (a list of folders, empty by default) says where Tesla Dashcam recordings may be chosen from; it can only be changed in `config.yaml`. Do not add other keys to the `tesla` section.

### Optional local PIN lock

For a single-user deployment on a trusted local network, set `pin_lock.enabled: true` in
`config.yaml`. The PIN itself never goes in YAML. Generate an scrypt hash without putting the
PIN in shell history, then set the named environment variable before starting the backend:

```powershell
$env:DRONE_MAPPING_PIN_HASH = python -c "from getpass import getpass; from backend.services.share_links import hash_password; print(hash_password(getpass('PIN: ')))"
```

The prompt does not echo or store the PIN in shell history. Use a persistent secret manager or
service environment for production; the PowerShell assignment above lasts only for that shell.
While enabled, non-share UI and API paths and `/processed` files require an unlock cookie. Share
routes (`/share/*` and `/view/share/*`) and the static shell assets needed to load a public share
view deliberately bypass the PIN gate: share access is authorized by the link token and, when
configured, its password instead. `/health`, `/metrics`, FastAPI docs (`/docs`, `/openapi.json`,
and `/redoc`), plus `/pin-lock/status` and `/pin-lock/unlock` remain open for operations and
authentication. Unlock with `POST /pin-lock/unlock` JSON `{"pin":"..."}`; a successful `204` sets
an HttpOnly, SameSite=Lax cookie valid for `session_ttl` seconds (8 hours by
default). Check only the non-secret state at `GET /pin-lock/status`. Restarting the backend clears
all unlock sessions. If the configured hash environment variable is absent, the backend refuses to
start rather than silently running unlocked.

Repeated wrong PINs from the same client are throttled: after 5 consecutive failures each
further attempt is delayed with exponential backoff, and after 10 the client is locked out for
15 minutes. Blocked attempts return `429` with a `Retry-After` header; a correct PIN clears the
PIN counter. Share-link password unlocks at `POST /share/token/{token}/unlock` use a separate
per-client limiter with the same thresholds, so their failures do not count against PIN attempts.
Both counters live in memory and reset when the backend restarts.

### One API process only (v2.0.4)

PIN unlock sessions, share-link unlock sessions, and PIN/share throttles are process-local. Run
one API process on one host: do not add Uvicorn/Gunicorn workers or place multiple API containers
or hosts behind a proxy. Multi-process and cross-host API serving are unsupported in v2.0.4; this
limitation does not add cross-process coordination.

Where splitting a throttle would weaken it, the contract is enforced rather than only documented.
Only one process wins the job-queue lock; a process that loses it refuses to start when PIN lock is
enabled or when a live password-protected share link exists. Because such a link can also be
created after startup, `POST /export/reconstructions/{id}/share-link` returns `409` from a
non-owning process when a password is supplied. Share links without a password are unaffected — they
have no unlock throttle to split.

### Binding beyond loopback

`deployment.host` defaults to `127.0.0.1`. If you set it to a LAN address or `0.0.0.0` while
neither `pin_lock` nor `api_key` is enabled, the backend refuses to start — an unauthenticated API
on the network would expose every project and file. Enable a PIN lock (or automation key), keep the
loopback bind, or, only if you genuinely intend an open LAN deployment, set
`deployment.allow_unauthenticated_lan: true` to override the guard.

List every browser origin that may call the API in `deployment.cors_origins`. Wildcards are
rejected at startup.

```yaml
deployment:
  host: "192.168.1.50"
  port: 8000
  cors_origins:
    - "http://192.168.1.50:5173"
```

### Requests from other websites

Anything that changes something (every method except `GET`, `HEAD` and `OPTIONS`) is refused with
`403` when a browser says another website sent it, including a page on another port of the same
machine. Scripts and command-line clients send no such headers and are not affected. Behind a proxy
that serves the app under another name over plain HTTP, add that address (for example
`http://mapper.lan`) to `deployment.cors_origins`.

### Host header allowlist

The backend only answers requests addressed to a host it recognises. This blocks DNS rebinding,
where a page on an attacker's domain re-resolves to `127.0.0.1` and becomes same-origin with your
loopback instance — CORS cannot stop that, because the browser considers it the same origin.

The allowlist is derived automatically from `deployment.host`, every hostname in
`cors_origins`, and loopback, which covers every setup above. Set `deployment.allowed_hosts`
explicitly only when you reach the app by an address none of those name — most often a container
published on a LAN IP:

```yaml
deployment:
  allowed_hosts:
    - "192.168.1.50"
    - "mapper.lan"
```

A request with an unlisted `Host` header gets `400 Invalid host header`. Use `["*"]` to disable the
check entirely, which is only reasonable behind a reverse proxy that already validates the host.

### Optional automation API key

For scripts that cannot retain the PIN unlock cookie, enable `api_key.enabled: true` alongside
`pin_lock.enabled: true`. The key is an alternative credential for the same protected routes; it
does not create a separate authentication system or make an otherwise-unlocked app private. Store
only its scrypt hash in the named environment variable:

```powershell
$env:DRONE_MAPPING_API_KEY_HASH = python -c "from getpass import getpass; from backend.services.share_links import hash_password; print(hash_password(getpass('API key: ')))"
```

The prompt does not echo or store the key in shell history. After restarting the backend, send the
plain key only in the `X-Drone-Mapping-Key` request header, for example:

```powershell
curl.exe -H "X-Drone-Mapping-Key: your-key" http://127.0.0.1:8000/sessions
```

Never put the plain key in `config.yaml`, a URL, or a script committed to source control. To revoke
it, replace the environment variable with a newly generated hash and restart the backend; every
previous key immediately stops working. An enabled API-key block without an enabled, valid PIN lock
is rejected at startup. `/metrics` intentionally remains unauthenticated for local Prometheus
scraping, exactly as documented below.

### Prometheus metrics

`GET /metrics` remains reachable without an unlock cookie, including while the optional PIN lock
is enabled, so a local scraper can check it. Keep the default loopback bind; if the backend is
exposed on a LAN, protect this endpoint with a reverse proxy or firewall. It returns Prometheus
text exposition with the fixed application version, process start time, and a lightweight `SELECT
1` database probe. It deliberately emits no project, file, user, or location data and does not
scan application tables.

### Backend logs

The backend writes JSON Lines to `logs/backend.jsonl` by default. The `logging` block in
`config.yaml` sets its level, directory, file name, rotation size, and retention count; set
`enabled: false` to turn it off. The path resolves relative to the config file, and rotation is
handled by Python's standard library — nothing is sent anywhere.

## 5. Optional tools

Everything below is detected at runtime. Missing tools degrade specific features; they never break
startup or the test suite.

| Tool | Needed for | What happens without it |
|---|---|---|
| `colmap` | Reconstruction SfM | The run fails with `COLMAP is not installed`, and Activity shows the command that installs it. |
| `torch` + `gsplat` + CUDA GPU | Splat training, pictures of the scenes, server-side video render | The job completes COLMAP-only, and its session shows a photo; server video rendering tells you to record in the browser instead. Manual two-step install — see [SETUP.md](SETUP.md). |
| SuGaR | Mesh export | Mesh export fails with `SuGaR is not installed`. No pip package exists; install from the upstream project. |
| PotreeConverter | Potree export | Install the [PotreeConverter](https://github.com/potree/PotreeConverter) executable on `PATH`, or point `POTREE_CONVERTER` at it. Download a reconstruction LAS first, then choose **Generate Potree**; the API writes `exports/{id}/potree/metadata.json` and its hierarchy. |

## 6. GPU splat training (optional)

Torch and gsplat are **deliberately not** in the dependency groups — CUDA-enabled torch is not on the default PyPI index, and gsplat must compile against your torch/CUDA combination. Follow the step-by-step in [SETUP.md](SETUP.md). Without them, everything still works except splat training itself: reconstructions complete in `colmap_only` mode.

## Uninstall / clean state

All state is local and file-based: delete `data/` (database), `processed/` (thumbnails), `exports/` (outputs), and `imports/` (your images) to reset. `uv tool uninstall drone-video-geotagger` removes the command-line tools.
