#!/usr/bin/env bash
# Build the arm64 macOS application bundle. Run from the repository root after building frontend/dist.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

if [[ "$(uname -m)" != "arm64" ]]; then
    printf '%s\n' "macOS bundle builds are arm64-only; run this script on an arm64 Mac." >&2
    exit 1
fi

if [[ ! -f "frontend/dist/index.html" ]]; then
    printf '%s\n' "frontend/dist/index.html is missing. Run: cd frontend; npm ci; npm run build" >&2
    exit 1
fi

# The OpenCV wheel from PyPI brings in FFmpeg with libx264 and libx265, which are GPL. The app
# reads no video through OpenCV, so the bundle gets a build without them. Homebrew is left out
# of the search because the build would use whatever is installed there.
ENABLE_HEADLESS=1 MACOSX_DEPLOYMENT_TARGET=14.0 \
CMAKE_ARGS="-DWITH_FFMPEG=OFF -DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew" \
    uv sync --frozen --inexact --group backend \
    --no-binary-package opencv-python-headless --reinstall-package opencv-python-headless

uv run --frozen --no-sync python -m PyInstaller --noconfirm --clean --onedir --windowed --name "Telemetry Frame Mapper" --specpath build \
    --runtime-hook "$repo_root/packaging/common/runtime_paths.py" \
    --add-data "$repo_root/config.yaml:." \
    --add-data "$repo_root/alembic.ini:." \
    --add-data "$repo_root/backend/db/migrations:backend/db/migrations" \
    --add-data "$repo_root/frontend/dist:frontend/dist" \
    --collect-all backend \
    --collect-all msplat \
    --collect-all drone_video_geotagger \
    --collect-all rasterio \
    backend/__main__.py
