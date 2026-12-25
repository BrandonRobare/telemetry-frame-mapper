# The local Dashsplat runner

> **Note, 2026-12-24.** The owner decided that the app builds Tesla scenes with its own camera
> layout and Mac trainer, not with Dashsplat
> ([#1184](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1184),
> [#1187](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1187),
> [#1188](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1188)). **The app's own scenes do not use this runner.**
> This page only describes the Dashsplat installation check.

The app can check a [Dashsplat](https://github.com/R44VC0RP/dashsplat) installation that you make and keep yourself, and say what is missing. It does not run a reconstruction. `GET /sessions/{id}/tesla/runner`, on the computer that runs the app, lists what is missing from the installation.

The one supported revision is [`56c652ff96df4667009f3e7e2bb30985e1963c2f`](https://github.com/R44VC0RP/dashsplat/tree/56c652ff96df4667009f3e7e2bb30985e1963c2f). Line numbers below are at that revision.

**The blocker to know first:** you need a camera calibration for your own car, and this revision has no supported way to make one. See [The camera calibration](#the-camera-calibration).

## Configure

Add to `config.yaml`, in the same `tesla` section as `media_roots`. The settings screen and API cannot set it.

```yaml
tesla:
  dashsplat_dir: /full/path/to/dashsplat
  accepted_models: []   # see Models and licences
```

The folder must be a full path with no link in it, owned by you, not writable by others, and outside the folders the app serves.

## Install

You need a Mac with Apple Silicon, or x86-64 Linux with an NVIDIA GPU. The upstream [README](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/README.md) says there is no single Mac installer. [`pipeline/cuda/setup-drive.sh`](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/cuda/setup-drive.sh) is its fullest list; on a Mac use Homebrew where it uses apt.

1. `git clone` Dashsplat and check out the revision above. Keep the checkout unchanged.
2. Install `git`, Bun, a C++ compiler, CMake, Ceres and, on a Mac, the Xcode command line tools. Programs are looked for only in `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` and `/bin`.
3. Make `.venv` with Python 3.12 holding PyTorch, torchvision, NumPy, SciPy, OpenCV (headless), PyAV, Pillow, transformers, huggingface_hub and safetensors, and link `envs/stitch` to it (`ln -sfn ../.venv envs/stitch`).
4. For the full preset, clone [Depth-Anything-3](https://github.com/ByteDance-Seed/Depth-Anything-3) at `3d835ec1a5802d64a8b8b15f817a1ab54809bfe4` and [metalsplat](https://github.com/tchauffi/metalsplat) at `84e8c3a433f71c107e9387d3f72a765436c11f6e` into `third_party/`, then `.venv/bin/pip install --no-deps -e third_party/Depth-Anything-3`.
5. Build the solvers and helpers into `work/` and the viewer with Bun, as in lines 30 to 34 of `setup-drive.sh`.
6. Fetch the models (below) and provide the calibration.

On a Mac the runner also needs its viewer host running, on this machine only: `bun deploy/serve.ts viewer/dist scene 8090 127.0.0.1`. On Linux it starts its own.

## Models and licences

The app downloads nothing. Read each licence, then fetch the model yourself. A model marked **approval** also needs its full name in `tesla.accepted_models`.

| Model (provider is the first part) | Revision | Fetched size | Licence | Needed for |
|---|---|---:|---|---|
| `facebook/mask2former-swin-large-cityscapes-panoptic` | `544d76fe93971ee046dacae19b6d4f6ecb5d9088` | 0.87 GB | **approval**: card says "other"; trained on Cityscapes, non-commercial terms | every run |
| `google/siglip2-base-patch16-224` | `75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2` | 1.54 GB | Apache-2.0 | Linux (a Mac uses Apple Vision) |
| `depth-anything/DA3-LARGE-1.1` | `0e109ae307c5982f319a67cf6f9f99ccdc0ec97c` | 1.64 GB | **approval**: card says Apache-2.0, the authors' table CC BY-NC 4.0 | full |
| `depth-anything/DA3METRIC-LARGE` | `4010e39f3634a45bc60553321fb49fb760bd594e` | 1.34 GB | Apache-2.0 | full |

Sources: [THIRD_PARTY.md](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/THIRD_PARTY.md) and [`drive_models.py`](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/cuda/drive_models.py) for revisions and licences; the Hugging Face file lists at those revisions for sizes and hashes, which `runner.py` holds file by file. Generated video is always off, so `nvidia/difix_ref` is not needed.

The runner loads models by name from `third_party/hf`, so each needs a `refs/main` file holding its revision. For each model, with the file names from `runner.py`:

```sh
cd /full/path/to/dashsplat
model=depth-anything/DA3METRIC-LARGE
revision=4010e39f3634a45bc60553321fb49fb760bd594e
HF_HOME=$PWD/third_party/hf .venv/bin/hf download "$model" config.json model.safetensors --revision "$revision"
repo=third_party/hf/hub/models--$(echo "$model" | sed 's|/|--|')
mkdir -p "$repo/refs" && printf %s "$revision" > "$repo/refs/main"
```

Upstream's `drive_models.py` does the same for all its models, including ones this app does not use.

## The camera calibration

`calib/rig.json` and `calib/masks/<camera>.png` hold the six lenses and where they sit on the car.

- Every rig mode starts from that stored file ([`calibration.py`](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/run/calibration.py#L459-L461) line 461). Upstream does not ship one, and nobody else's should be copied.
- `pipeline/calib` solves one from footage, but it is tied to its author's drive: the [time windows](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/calib/features.py#L118-L130) and [body masks](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/calib/features.py#L19-L115) are written into the code, as are [starting positions for one car model](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/calib/solve.py#L8-L19). The upstream README says to expect to adapt it.
- So **there is no supported way at this revision** to calibrate your own car. What is left is to adapt a *separate copy* of those scripts (a changed installation is refused), run them on your footage, and put their `rig.json` and masks in `calib/`. Nobody here has tried this.
- How much footage: the author's solve used 164 sets of six frames from five moving stretches, about 39 seconds in all, plus about 4 seconds held out ([report](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/calib/REPORT.md)). Upstream's own refit, which already needs a stored rig, asks for 120 moving seconds with two turns of at least 12 degrees.

Rig mode `verify`, the default, compares your footage with limits measured on the author's car and stops unless `calib/rig.json` is byte for byte his. With your own calibration only `stored` works, and it checks camera names and picture sizes, not whether the calibration fits your car.

A window qualifies only with front pictures of 2896x1876 and others of 1448x938. Other cameras are not supported.

## What is run

```text
.venv/bin/python pipeline/run/drive.py run <staged folder> --name tfm-<n>
  --quality preview|full --rig stored|verify --window <start> <end> --clip none
```

The arguments are those of [`drive.py`](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/run/drive.py#L805-L828) lines 807 to 821. `--window` is in seconds on the front camera's frame-counter clock. `--clip none` means [no generated video](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/run/clips.py#L21-L27). There is no shell, and no other argument can be added.

## Disk and memory

These are upstream's figures for its author's machine and a 30-second window. None were measured here.

- About 15 GB of working files per window, plus models ([README](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/README.md#L95-L106)). Earlier attempts are kept and use more.
- GPU memory peaks: 5.2 GB for masks, 6.1 GB for depth; the earlier fit used 6 to 8 GB of main memory and the final one was not measured ([PORT.md](https://github.com/R44VC0RP/dashsplat/blob/56c652ff96df4667009f3e7e2bb30985e1963c2f/pipeline/cuda/PORT.md#L35-L49)).
- The author used a Mac with 96 GB and NVIDIA cards with 48 GB. No smaller machine is known to work.

## What stays offline

Runs are given a small environment with Hugging Face and transformers set offline, so a missing model fails instead of being fetched. The check itself opens no connection. This does not sandbox the runner or the programs it starts.

## What the check does and does not verify

- It runs only the system `git`, to read the objects of the installed checkouts. It verifies each object against its name and each file against the pinned revision, with an empty git directory of its own, so the checkout's settings and hooks do not apply. Nothing from the installation is executed.
- Python packages are checked for presence, not version, and their dependencies are not checked.
- Built solvers, the viewer build, `.venv` and `tools/run-chase` are checked for presence only. They are as trustworthy as whoever installed them.
- Links inside `work/` are allowed when they stay inside the installation, because the runner and its setup make them.
- Free disk space, memory and whether the viewer host is running are not checked.
- No reconstruction has been run with this app. A complete check is not evidence that a run will succeed.
