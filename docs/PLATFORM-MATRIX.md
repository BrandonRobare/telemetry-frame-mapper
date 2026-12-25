# Platform feature matrix (v3.5)

One-table capabilities across distribution and hardware boundaries, per #791/#818.

| Capability | Source (Linux/Mac dev) | Windows installer | Docker image | macOS bundled app (arm64, macOS 14+, Python 3.12/3.13) |
|---|---|---|---|---|
| CLI geotagging (ffmpeg + exiftool) | ✅ | ✅ | ✅ | ✅ (Homebrew tools discovered at runtime) |
| Import / review / coverage / mission planning | ✅ | ✅ | ✅ | ✅ |
| GPS sync, session logs, defects, compare | ✅ | ✅ | ✅ | ✅ |
| COLMAP reconstruction | ✅ w/ COLMAP on PATH | ✅ w/ COLMAP on PATH | ✅ (bundled) | ✅ w/ COLMAP installed |
| `colmap_only` output | ✅ | ✅ | ✅ | ✅ |
| Semantic segmentation (per-frame, CPU) | ✅ (transformers group) | ⚠️ install `semantic` group manually | ✅ (since #872) | ✅ |
| Native splat training — CUDA | ⚠️ manual torch/gsplat, NVIDIA GPU | ⚠️ manual | ⚭ not installed | — |
| Native splat training — Metal (msplat) | ⚠️ experimental, Mac with `splat-metal` | — | — | ⚠️ experimental; arm64 + macOS 14+, validated on Apple M5 only, [compared with CUDA on one scene](benchmarks/cuda-metal-heldout-parity.md#result-2026-12-24-pass) |
| Splat viewing / annotations / measurements / flythrough | ✅ | ✅ (CUDA-trained splats) | ✅ | ✅ |
| Splat cleanup and compression | Optional, run `npm ci --prefix tools/splat-transform` | — | — | — |
| Exports (survey report, geopackage, KML, USD, potree, orthomosaic) | ✅ | ✅ | ✅ | ✅ |
| Per-Gaussian semantic labeling | CUDA-only (expected-depth rendering) | CUDA-only | — | ✕ (boundary per #791) |

## Boundary notes

- Profile and Volume need a georeferenced reconstruction with a trained splat. They have been
  tested on synthetic splats only.
- The [local Dashsplat preview](tesla/INSPECT.md) is a separate developer tool for an
  existing Dashsplat scene. It is not how the app builds [Tesla scenes](#tesla-dashcam).

- **Per-frame CPU segmentation** (six super-categories) works everywhere the `semantic`
  dependency group is installed.
- **Per-Gaussian splat labeling** requires CUDA expected-depth rendering through the CUDA renderer
  and is outside the supported Mac scope.
- The full Mac floor is: Apple Silicon (arm64), macOS 14+, Python 3.12 or 3.13. Everything above
  except Metal training also works on older/non-arm64 setups; Metal training cannot install there
  (msplat ships `macosx_14_0_arm64` cp312/cp313 wheels only).
## Tesla Dashcam

Added after v3.5.0. Only source installs have been tried. A scene is built by a backend job,
`POST /sessions/{session_id}/tesla/drives/{digest}/scene`, and `GET /sessions/{session_id}/tesla/scenes`
lists the attempts (see `/docs` on the running app). What the screens offer is in the
[user manual](USER-MANUAL.md#tesla-dashcam-clips).

| Capability | Where it works |
|---|---|
| Choose and inspect clips, measure timing, save a window, route | Source install on a Mac. Needs `ffprobe` and `ffmpeg`. |
| Build a 3D scene | Mac with Apple silicon only (see [INSTALL.md](INSTALL.md#tesla-dashcam) for what it needs). |
| Windows, Linux, Docker, Windows installer, packaged macOS app | Untested. No scene building outside an Apple silicon Mac. Docker with published ports refuses choosing recordings. |

**Recordings.** MP4 files with the car's own names, from `RecentClips`, `SavedClips` or
`SentryClips`. The video must be H.264 or HEVC. The cameras are front, back, left and right
repeater, and left and right pillar. Files under `EncryptedClips` are never opened. A scene needs
all six cameras. HEVC is untested for scenes.

**Telemetry** (speed, heading, position) is read from H.264 clips only, and parked clips often
have none. Without it:

- Cameras are lined up from the pictures and file ends. This often fails, and the window is then
  blocked.
- Without a position, the route is not drawn. Camera pictures still show.
- Without a speed, a scene has no known size and floating matter is not cleared from the car's
  path. This is untested on real recordings.

**Window lengths.** A saved window can be up to 5 minutes. A scene takes at most 30 seconds, needs
at least about 5, and the car must move (15 m or more when the speed is known).

**Privacy.** The recordings are only read, never changed or copied. The app's database keeps their
file locations, the measured timing (which holds positions) and the saved windows. A scene is kept
in `data_dir/tesla_scenes/` as `scene.ply` and `scene.json`; working pictures are deleted when the
build ends. Scene files are not in any backup, and backups sent off the computer leave out the
Tesla records. Deleting the session deletes its scenes, not your recordings. A scene and its
pictures show real places: treat them as private. Anyone who can open the app can see a drive's
route and camera pictures; share links cannot.

**Untested.** Cars other than the one used for development, night, rain, dense moving traffic,
blue or dusk sky in scenes, and removable or slow drives. One overcast daytime window has been
built into a scene end to end. Moving vehicles are not removed, and the scene is foggy away from
the car's path.
