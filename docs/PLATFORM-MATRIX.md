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
- The [local Dashsplat preview](tesla/INSPECT.md) requires a separate developer
  build and an existing scene. The app has no TeslaCam import or scene generation.

- **Per-frame CPU segmentation** (six super-categories) works everywhere the `semantic`
  dependency group is installed.
- **Per-Gaussian splat labeling** requires CUDA expected-depth rendering through the CUDA renderer
  and is outside the supported Mac scope.
- The full Mac floor is: Apple Silicon (arm64), macOS 14+, Python 3.12 or 3.13. Everything above
  except Metal training also works on older/non-arm64 setups; Metal training cannot install there
  (msplat ships `macosx_14_0_arm64` cp312/cp313 wheels only).