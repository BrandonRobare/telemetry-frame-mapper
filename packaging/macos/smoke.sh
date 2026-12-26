#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

app="$repo_root/dist/Telemetry Frame Mapper.app/Contents/MacOS/Telemetry Frame Mapper"
if [[ ! -x "$app" ]]; then
    printf 'macOS application bundle is missing or not executable: %s\n' "$app" >&2
    exit 1
fi

bundle="$repo_root/dist/Telemetry Frame Mapper.app"
video_libraries="$(find "$bundle" \( -name 'libx26[45]*' -o -name 'libav[cdfu]*' -o -name 'libsw[rs]*' \
    -o -name 'libpostproc*' -o -name 'libvidstab*' -o -name 'librubberband*' \) -type f)"
if [[ -n "$video_libraries" ]]; then
    printf 'FAIL: the bundle contains FFmpeg or GPL video libraries:\n%s\n' "$video_libraries" >&2
    exit 1
fi
# OpenCV is built on the machine that makes the bundle, so it could end up needing that macOS.
needs="$(vtool -show-build "$(find "$bundle" -name 'cv2*.so' -type f | head -1)" | awk '/minos/ {print $2}')"
if [[ -z "$needs" || "${needs%%.*}" -gt 14 ]]; then
    printf 'FAIL: the bundled OpenCV needs macOS %s; the app supports 14 and later.\n' "$needs" >&2
    printf 'If uv reused an older build, run: uv cache clean opencv-python-headless\n' >&2
    exit 1
fi

smoke_root="$(mktemp -d "${TMPDIR:-/tmp}/tfm-macos-smoke.XXXXXX")"
stdout="$smoke_root/stdout.log"
stderr="$smoke_root/stderr.log"
app_pid=""
app_data="$smoke_root/Library/Application Support/Telemetry Frame Mapper"

# #859: the app must never inherit runtime selectors from the CI environment.
# Scrub everything and re-approve an explicit allowlist at launch (below);
# prove it with a sentinel DATABASE_URL that must stay untouched.
sentinel_db="$smoke_root/never-touch.db"
export DATABASE_URL="sqlite:///$sentinel_db"   # must NOT reach the app
export DRONE_MAPPING_PIN_HASH="sentinel-pin"   # must NOT reach the app

# Sanitized configuration: storage roots, logs and backup locations all live
# under the temporary home, and background watchers/backup are disabled, so
# the smoke cannot read or write real user data even if it boots (#859).
mkdir -p "$app_data"
cat > "$app_data/config.yaml" <<YAML
imports_dir: "$smoke_root/imports"
processed_dir: "$smoke_root/processed"
exports_dir: "$smoke_root/exports"
data_dir: "$smoke_root/data"
logging:
  enabled: false
deployment:
  host: "127.0.0.1"
  port: 8000
  auto_open_browser: false
  cors_origins:
    - "http://localhost:5173"
  allow_unauthenticated_lan: false
pin_lock:
  enabled: false
api_key:
  enabled: false
auto_import:
  enabled: false
  roots: []
backup:
  local_destinations: []
  rclone_remote: ""
  pre_migration_keep: 0
  targets: {}
  schedule:
    enabled: false
    target: ""
    daily_at: "02:00"
remote_worker:
  enabled: false
webodm:
  enabled: false
cesium_ion:
  enabled: false
YAML

cleanup() {
    if [[ -n "$app_pid" ]] && kill -0 "$app_pid" 2>/dev/null; then
        kill "$app_pid" 2>/dev/null || true
        wait "$app_pid" 2>/dev/null || true
    fi
    # The sentinel database proves the inherited DATABASE_URL never leaked.
    if [[ -e "$sentinel_db" ]]; then
        printf '%s\n' "FAIL: smoke runtime mutated the inherited DATABASE_URL sentinel" >&2
        rm -rf "$smoke_root"
        exit 1
    fi
    rm -rf "$smoke_root"
}
trap cleanup EXIT

# A bare import survives a bundle with no GDAL/PROJ data -- rasterio only
# reads it lazily on first CRS or driver use -- so this probe actually
# resolves a CRS through PROJ, round-trips a GeoTIFF through GDAL, and writes
# a LAZ point cloud through the lazrs backend. Same environment isolation as
# the real launch below, so it never touches the runner's actual user profile.
if ! capability_check="$(env -i \
    HOME="$smoke_root" \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="${TMPDIR:-/tmp}" \
    "$app" --check-reconstruction-deps 2>&1)"; then
    printf 'FAIL: packaged app cannot use laspy/rasterio:\n%s\n' "$capability_check" >&2
    exit 1
fi
printf '%s\n' "$capability_check"

# Launch with an explicit environment allowlist: the bare PATH is deliberate
# so the runtime-hook Homebrew discovery under #832 is exercised.
env -i \
    HOME="$smoke_root" \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="${TMPDIR:-/tmp}" \
    "$app" >"$stdout" 2>"$stderr" &
app_pid=$!
deadline=$((SECONDS + 90))
health_url="http://127.0.0.1:8000/health"

while (( SECONDS < deadline )); do
    if ! kill -0 "$app_pid" 2>/dev/null; then
        printf '%s\n' "Packaged app exited before health check. stderr:" >&2
        cat "$stderr" >&2
        exit 1
    fi
    if curl --fail --silent --show-error --max-time 2 "$health_url" >/dev/null; then
        break
    fi
    sleep 2
done

if ! curl --fail --silent --show-error --max-time 2 "$health_url" >/dev/null; then
    printf '%s\n' "Packaged app did not become healthy. stderr:" >&2
    cat "$stderr" >&2
    exit 1
fi

# #832: the app was launched with a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin).
# The runtime hook must still surface Homebrew tools; without it this fails.
# First-call Metal/torch init in the bundle can exceed short timeouts on a
# hot runner, so probe with retries and a generous per-attempt budget.
resources_json=""
for _attempt in 1 2 3; do
  resources_json="$(curl --fail --silent --show-error --max-time 30 \
      "http://127.0.0.1:8000/system/resources" 2>/dev/null)" && break
  printf '%s\n' "retrying /system/resources probe..." >&2
  sleep 2
done
if [[ -z "$resources_json" ]]; then
  printf '%s\n' "FAIL: /system/resources probe never returned under the bundled app (bare PATH); see stderr above." >&2
  exit 1
fi
missing_tools="$(printf '%s' "$resources_json" | uv run --frozen --no-sync python -c '
import json
import sys
payload = json.load(sys.stdin)
tools = {tool["key"]: tool for tool in payload.get("tools", [])}
print(" ".join(key for key in ("ffmpeg", "exiftool")
               if not tools.get(key, {}).get("available")))
')"
if [[ -n "$missing_tools" ]]; then
    printf 'FAIL: packaged tool discovery regressed: %s not found under the bare PATH\n' \
        "$missing_tools" >&2
    exit 1
fi

for path in "$app_data/config.yaml" "$app_data/data" "$app_data/imports" "$app_data/processed" "$app_data/exports"; do
    if [[ ! -e "$path" ]]; then
        printf 'Packaged app did not create expected data path: %s\n' "$path" >&2
        exit 1
    fi
done

database="$smoke_root/data/drone_mapping.db"   # data_dir in the config above
if [[ ! -f "$database" ]]; then
    printf '%s\n' "Packaged app did not create its SQLite database in the configured data_dir" >&2
    exit 1
fi

actual_head="$(uv run --frozen --no-sync python -c "import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute('select version_num from alembic_version').fetchone()[0])" "$database")"
expected_head="$(uv run --frozen --no-sync python -c "from alembic.config import Config; from alembic.script import ScriptDirectory; print(ScriptDirectory.from_config(Config('alembic.ini')).get_current_head())")"
if [[ "$actual_head" != "$expected_head" ]]; then
    printf 'Migration head mismatch: database=%s source=%s\n' "$actual_head" "$expected_head" >&2
    exit 1
fi

printf 'macOS bundle health and migration smoke passed at revision %s\n' "$actual_head"
