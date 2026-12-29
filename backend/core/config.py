from __future__ import annotations

import copy
import ipaddress
import locale
import logging
import math
import os
import threading
from dataclasses import dataclass, field
from functools import cache, lru_cache
from pathlib import Path
from urllib.parse import urlparse

import yaml

from backend.core.application_logging import logging_config
from backend.core.retired_config import pop_retired_keys
from backend.services.camera_calibration import default_camera_profiles, normalize_profiles

logger = logging.getLogger(__name__)

_FLAG_WORDS = {"true": True, "yes": True, "on": True, "false": False, "no": False, "off": False}


class ConfigError(ValueError):
    """config.yaml cannot be used. The message names the key, never its value."""


@cache
def _warn_once(message: str) -> None:
    logger.warning(message)


# Keyed by content, not mtime: a save within one clock tick can never be missed.
@lru_cache(maxsize=4)
def _parse_config_yaml(raw: bytes, name: str) -> dict:
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        # Earlier versions read the file in the system encoding, so such a file worked.
        try:
            text = raw.decode(locale.getpreferredencoding(False))
        except UnicodeDecodeError:
            raise ConfigError(f"{name} must be saved as UTF-8 text") from None
        _warn_once(f"{name} is not UTF-8; it was read in the system encoding. Save it as UTF-8.")
    try:
        data = yaml.safe_load(text) or {}
    except (yaml.YAMLError, ValueError) as exc:
        # The parser's own message quotes the line, which could hold a secret.
        mark = getattr(exc, "problem_mark", None)
        where = f" at line {mark.line + 1}, column {mark.column + 1}" if mark else ""
        raise ConfigError(f"{name} is not valid YAML{where}") from None
    if not isinstance(data, dict):
        raise ConfigError(
            f"{name} must contain 'key: value' settings at the top level, "
            f"not a {type(data).__name__}"
        )
    return data


def read_config_yaml(path: str = "config.yaml") -> dict:
    """Return the settings in *path* as a private copy; empty when it does not exist."""
    try:
        raw = Path(path).read_bytes()
    except FileNotFoundError:
        return {}
    return copy.deepcopy(_parse_config_yaml(raw, Path(path).name))


def _section(data: dict, *keys: str) -> dict:
    """Return a nested section. An empty (or ``false``) one means "use the defaults"."""
    for depth, key in enumerate(keys, start=1):
        data = data.get(key) or {}
        if not isinstance(data, dict):
            raise ConfigError(f"{'.'.join(keys[:depth])} must be a mapping")
    return data


def _number(key: str, value: object) -> int | float:
    if isinstance(value, str):
        for kind in (int, float):
            try:
                value = kind(value)
                break
            except ValueError:
                continue
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not math.isfinite(value)
    ):
        raise ConfigError(f"{key} must be a number")
    return value


def _flag(key: str, value: object) -> bool:
    if isinstance(value, str):
        value = _FLAG_WORDS.get(value.strip().lower())
    if value not in (True, False):
        raise ConfigError(f"{key} must be true or false")
    return bool(value)


def _checked(defaults: dict, configured: dict, prefix: str = "") -> dict:
    """Check configured values against the type of their default.

    Blank values are left out, so the default applies. Unknown keys pass through.
    """
    result = {}
    for name, value in configured.items():
        key = f"{prefix}{name}"
        default = defaults.get(name)
        if name not in defaults:
            pass
        elif value is None:
            continue
        elif isinstance(default, bool):
            value = _flag(key, value)
        elif isinstance(default, int | float):
            value = _number(key, value)
        elif isinstance(default, list | dict):
            if not isinstance(value, type(default)):
                if not value:
                    continue
                kind = "list" if isinstance(default, list) else "mapping"
                raise ConfigError(f"{key} must be a {kind}")
        elif isinstance(value, list | dict):
            raise ConfigError(f"{key} must be a single value")
        result[name] = value
    return result


@dataclass
class AppConfig:
    altitude_ft: float = 200
    fov_horizontal_deg: float = 83
    fov_vertical_deg: float = 53
    image_width_px: int = 4000
    image_height_px: int = 3000
    desired_side_overlap: float = 0.70
    desired_forward_overlap: float = 0.80
    lane_spacing_ft: float = 105
    default_video_fps: float = 2.0
    target_crs: str = "EPSG:32617"
    default_basemap: str = "esri_satellite"
    basemap_providers: list[dict] = field(
        default_factory=lambda: [
            {
                "id": "esri_satellite",
                "label": "Esri Satellite",
                "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
                "attribution": "© Esri",
                "offline": False,
            },
            {
                "id": "osm",
                "label": "OpenStreetMap",
                "url": "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
                "attribution": "© OpenStreetMap contributors",
                "offline": False,
            },
            {
                "id": "offline_mbtiles",
                "label": "Offline MBTiles/local tiles",
                "url": "/tiles/{z}/{x}/{y}.png",
                "attribution": "Local tiles",
                "offline": True,
            },
        ]
    )
    flight_log_match_tolerance_sec: float = 2.0
    dji_api_key_path: str = ""
    battery_range_m: float = 3000
    mission_buffer_pct: float = 0.10
    rth_altitude_ft: float = 100
    thumbnail_size_px: int = 200
    imports_dir: str = "./imports"
    processed_dir: str = "./processed"
    exports_dir: str = "./exports"
    data_dir: str = "./data"

    altitude_m: float = field(init=False)
    ground_width_m: float = field(init=False)
    ground_height_m: float = field(init=False)
    lane_spacing_m: float = field(init=False)

    def __post_init__(self):
        self.altitude_m = self.altitude_ft * 0.3048
        self.ground_width_m = (
            2 * self.altitude_m * math.tan(math.radians(self.fov_horizontal_deg / 2))
        )
        self.ground_height_m = (
            2 * self.altitude_m * math.tan(math.radians(self.fov_vertical_deg / 2))
        )
        self.lane_spacing_m = self.ground_width_m * (1 - self.desired_side_overlap)


_DIR_FIELDS = ("imports_dir", "processed_dir", "exports_dir", "data_dir")
_served_processed_dir: str | None = None


def pin_processed_dir(path: str) -> None:
    """Keep using *path*, which /processed serves, until the app restarts."""
    global _served_processed_dir
    _served_processed_dir = path


def _dir_in_use(key: str, path: Path) -> str:
    """Return *path*, or the misspelt folder an earlier version created for it.

    Earlier versions read config.yaml in the system encoding, so on Windows a
    non-ASCII folder name was garbled and the app filled the garbled folder.
    """
    try:
        garbled = Path(str(path).encode("utf-8").decode(locale.getpreferredencoding(False)))
    except UnicodeError:
        return str(path)
    if garbled == path or not garbled.is_dir():
        return str(path)
    used = path if path.exists() else garbled
    _warn_once(
        f"{key} is {path}, but an earlier version misread it and stored files in {garbled}. "
        f"Using {used}. To combine them, stop the app and move the files into {path}."
    )
    return str(used)


def load_config(path: str | None = None) -> AppConfig:
    """Return the settings in *path*, or the running app's settings when omitted.

    They differ only in ``processed_dir``: a change to it waits for a restart.
    """
    config_path = Path(path or "config.yaml")
    data = read_config_yaml(str(config_path))
    base = AppConfig()
    defaults = {
        name: getattr(base, name)
        for name, spec in AppConfig.__dataclass_fields__.items()
        if spec.init
    }
    values = _checked(defaults, {k: v for k, v in data.items() if k in defaults})
    if not all(isinstance(item, dict) for item in values.get("basemap_providers", [])):
        raise ConfigError("basemap_providers must be a list of mappings")

    # These differ only when config.yaml is a symlink: paths written in it follow
    # the link, while omitted ones have always been beside the link itself.
    config_dir = config_path.resolve().parent
    default_dir = config_path.absolute().parent
    for key in _DIR_FIELDS:
        if key in values:
            values[key] = _dir_in_use(key, config_dir / str(values[key]))
        elif key in data and (config_dir / "None").is_dir():
            values[key] = str(config_dir / "None")  # where a blank value used to point
        else:
            values[key] = str(default_dir / defaults[key])
    if path is None and _served_processed_dir is not None:
        values["processed_dir"] = _served_processed_dir
    return AppConfig(**values)


@lru_cache(maxsize=1)
def get_config() -> AppConfig:
    return load_config()


def default_reconstruction_config() -> dict:
    """Return reconstruction defaults without reading config.yaml."""
    return _reconstruction_config_from_data({})


def default_reconstruction_file_config() -> dict:
    """Return resettable file defaults without accelerator-managed fields."""
    from backend.services import accelerator

    config = default_reconstruction_config()
    for preset_name, preset in config["presets"].items():
        managed: set[str] = set()
        for kind in ("cuda", "metal", "cpu"):
            managed.update(accelerator.preset_overrides(kind, preset_name))
        for key in managed:
            preset.pop(key, None)
    return config


def _reconstruction_config_from_data(data: dict) -> dict:
    defaults: dict = {
        "default_preset": "quick",
        "colmap_threads": 8,
        "sift_max_features": 8192,
        "matcher": "exhaustive",
        "mapper": "incremental",
        "spatial_matcher_min_images": 150,
        "camera_model": "PINHOLE",
        "single_camera": True,
        "colmap_step_timeout_hours": 24,
        "dense_rerun": {
            "min_weak_run_frames": 2,
            "high_reprojection_error_px": 2.0,
            "context_frames": 1,
        },
        "camera_profiles": default_camera_profiles(),
        "presets": {
            "quick": {
                "iterations": 1000,
                "max_gaussians": 350000,
                "sh_degree": 1,
                "downscale_factor": 4,
            },
            "full": {
                "iterations": 30000,
                "max_gaussians": 1000000,
                "sh_degree": 2,
                "downscale_factor": 2,
            },
        },
    }
    pop_retired_keys(data)  # an upgraded config.yaml may still carry them (#804)
    recon = _section(data, "reconstruction")
    merged = {**defaults, **_checked(defaults, recon, "reconstruction.")}
    if not merged["colmap_step_timeout_hours"] > 0:
        raise ConfigError("reconstruction.colmap_step_timeout_hours must be more than 0")
    # Deep-merge presets: file overrides per-preset keys, defaults fill the rest.
    # Extra presets defined only in the file are included as they are.
    merged["presets"] = {
        **merged["presets"],
        **{
            name: {**preset, **_configured_preset(data, name, preset)}
            for name, preset in defaults["presets"].items()
        },
    }
    try:
        merged["camera_profiles"] = normalize_profiles(merged["camera_profiles"])
    except (TypeError, ValueError):
        raise ConfigError("reconstruction.camera_profiles has an invalid value") from None
    return merged


def _configured_preset(data: dict, preset: str, defaults: dict) -> dict:
    return _checked(
        defaults,
        _section(data, "reconstruction", "presets", preset),
        f"reconstruction.presets.{preset}.",
    )


def get_reconstruction_config(path: str = "config.yaml") -> dict:
    """Return the reconstruction section from config.yaml with defaults applied."""
    data = read_config_yaml(path)
    return _reconstruction_config_from_data(data)


def resolve_reconstruction_preset(
    preset: str,
    accelerator_kind: str,
    path: str = "config.yaml",
) -> dict:
    """Resolve base defaults, accelerator policy, then operator choices.

    Only keys omitted from ``reconstruction.presets`` inherit accelerator
    policy. Any configured value is authoritative, even when it equals the
    cross-platform base default.
    """
    from backend.services import accelerator

    base_presets = default_reconstruction_config()["presets"]
    if preset not in base_presets:
        raise KeyError(f"Unknown reconstruction preset: {preset}")
    data = read_config_yaml(path)
    pop_retired_keys(data)

    base = dict(base_presets[preset])
    resolved = {
        **base,
        **accelerator.preset_overrides(accelerator_kind, preset),
    }
    resolved.update(_configured_preset(data, preset, base))
    return resolved


def get_step_limit_s() -> float:
    """The longest one COLMAP command, or the video encoding of a fly-through, may take."""
    hours = get_reconstruction_config()["colmap_step_timeout_hours"]
    return min(hours * 3600.0, threading.TIMEOUT_MAX)


def get_remote_worker_config(path: str = "config.yaml") -> dict:
    """Return the explicitly opt-in network reconstruction worker settings.

    The token itself is never kept in YAML: ``auth_token_env`` names the
    environment variable that holds it.  HTTPS is required unless an operator
    deliberately opts into HTTP for an isolated development network.
    """
    data = read_config_yaml(path)

    defaults = {
        "enabled": False,
        "url": "",
        "auth_token_env": "REMOTE_WORKER_TOKEN",
        "timeout_seconds": 10,
        "poll_interval_seconds": 2,
        "allow_insecure_http": False,
    }
    result = {**defaults, **_checked(defaults, _section(data, "remote_worker"), "remote_worker.")}
    result["url"] = str(result["url"]).rstrip("/")
    result["auth_token_env"] = str(result["auth_token_env"])
    for key in ("timeout_seconds", "poll_interval_seconds"):
        result[key] = max(1, int(result[key]))
    return result


def get_webodm_config(path: str = "config.yaml") -> dict:
    """Return the explicitly opt-in WebODM connection settings.

    ``jwt_env`` names an environment variable; the JWT itself is deliberately
    never read from or written to YAML.
    """
    data = read_config_yaml(path)

    defaults = {
        "enabled": False,
        "url": "",
        "jwt_env": "WEBODM_JWT",
        "timeout_seconds": 30,
        "allow_insecure_http": False,
    }
    result = {**defaults, **_checked(defaults, _section(data, "webodm"), "webodm.")}
    result["url"] = str(result["url"]).rstrip("/")
    result["jwt_env"] = str(result["jwt_env"])
    result["timeout_seconds"] = max(1, int(result["timeout_seconds"]))
    return result


def default_ingest_config() -> dict:
    """Return ingest defaults without reading config.yaml."""
    return _ingest_config_from_data({})


def _ingest_config_from_data(data: dict) -> dict:
    defaults: dict = {
        "thumbnail_size_px": 200,
        "thumbnail_jpeg_quality": 75,
        "accepted_extensions": [".jpg", ".jpeg"],
        "blur_threshold": 100.0,
        "dark_threshold": 50.0,
        "bright_threshold": 210.0,
        "filter_zero_gps": True,
    }
    return {**defaults, **_checked(defaults, _section(data, "ingest"), "ingest.")}


def get_ingest_config(path: str = "config.yaml") -> dict:
    """Return the ingest section from config.yaml with defaults applied."""
    data = read_config_yaml(path)
    return _ingest_config_from_data(data)


def get_auto_import_config(path: str = "config.yaml") -> dict:
    """Return the opt-in SD-card/watch-folder import configuration.

    This deliberately lives outside the normal import paths: watched folders are
    an explicit allowlist and are never inferred from a mounted drive.
    """
    data = read_config_yaml(path)

    defaults = {
        "enabled": False,
        "roots": [],
        "poll_interval_seconds": 10,
        "stable_seconds": 30,
    }
    result = {**defaults, **_checked(defaults, _section(data, "auto_import"), "auto_import.")}
    result["roots"] = [root for root in result["roots"] if isinstance(root, str)]
    result["poll_interval_seconds"] = max(1, int(result["poll_interval_seconds"]))
    result["stable_seconds"] = max(0, int(result["stable_seconds"]))
    return result


def default_render_config() -> dict:
    """Return render defaults without reading config.yaml."""
    return _render_config_from_data({})


def _render_config_from_data(data: dict) -> dict:
    defaults: dict = {
        "flythrough_fps": 30,
        "flythrough_width": 1920,
        "flythrough_height": 1080,
        "thumbnail_size_px": 512,
        "thumbnail_quality": 85,
        "lod_preview_ratio": 0.10,
        "lod_medium_ratio": 0.50,
    }
    return {**defaults, **_checked(defaults, _section(data, "render"), "render.")}


def get_render_config(path: str = "config.yaml") -> dict:
    """Return the render section from config.yaml with defaults applied."""
    data = read_config_yaml(path)
    return _render_config_from_data(data)


def get_upload_limits_config(path: str = "config.yaml") -> dict:
    """Return upload size limits from config.yaml with defaults applied."""
    data = read_config_yaml(path)

    defaults = {
        "flight_log_max_bytes": 10 * 1024 * 1024,
        "srt_max_bytes": 10 * 1024 * 1024,
    }
    return {**defaults, **_checked(defaults, _section(data, "upload_limits"), "upload_limits.")}


def get_dji_api_key(config_path: str = "config.yaml") -> str | None:
    """Return the DJI API key from the configured file path or env var.

    Priority: ``DJI_API_KEY`` env var → file at ``dji_api_key_path``.
    Returns *None* when no key is available.
    """
    env_val = os.environ.get("DJI_API_KEY", "").strip()
    if env_val:
        return env_val

    data = read_config_yaml(config_path)

    key_path = data.get("dji_api_key_path")
    if not key_path:
        return None

    # Earlier versions looked in the working directory, so that stays the fallback.
    for folder in (Path(config_path).resolve().parent, Path.cwd()):
        try:
            return (folder / str(key_path)).read_text(encoding="utf-8").strip()
        except FileNotFoundError:
            continue
    return None


def get_browser_upload_config(path: str = "config.yaml") -> dict:
    """Return browser image upload safeguards from config.yaml with defaults applied."""
    data = read_config_yaml(path)

    defaults = {
        "chunk_size_bytes": 2 * 1024 * 1024,
        "max_file_bytes": 50 * 1024 * 1024,
        "max_total_bytes": 2 * 1024 * 1024 * 1024,
        "quota_bytes": 10 * 1024 * 1024 * 1024,
        "cleanup_after_hours": 24,
        "accepted_extensions": [".jpg", ".jpeg"],
    }
    return {**defaults, **_checked(defaults, _section(data, "browser_uploads"), "browser_uploads.")}


def get_tesla_config(path: str = "config.yaml") -> dict:
    """The ``tesla`` section; absent by default. Unknown keys are refused.

    Kept out of AppConfig, so that neither a settings change nor a reset can touch it.
    """
    section = _section(read_config_yaml(path), "tesla")
    # The last two belonged to a check that is gone. They are ignored, so an old file still starts.
    unknown = set(section) - {"media_roots", "dashsplat_dir", "accepted_models"}
    if unknown:
        raise ConfigError(f"tesla.{sorted(map(str, unknown))[0]} is not a setting")
    roots = section.get("media_roots") or []
    if not isinstance(roots, list) or not all(isinstance(root, str) for root in roots):
        raise ConfigError("tesla.media_roots must be a list of folders")
    return {"media_roots": [root for root in roots if root.strip()]}


def get_backup_config(path: str = "config.yaml") -> dict:
    """Return the secret-free destinations allowed for artifact backups."""
    data = read_config_yaml(path)

    defaults = {"local_destinations": [], "rclone_remote": ""}
    return {**defaults, **_checked(defaults, _section(data, "backup"), "backup.")}


def get_backup_schedule_config(path: str = "config.yaml") -> dict:
    """Return the opt-in daily backup schedule without exposing target values."""
    data = read_config_yaml(path)

    defaults = {"enabled": False, "target": "", "daily_at": "02:00"}
    schedule = _section(data, "backup", "schedule")
    return {**defaults, **_checked(defaults, schedule, "backup.schedule.")}


def get_logging_config(path: str = "config.yaml") -> dict:
    """Return validated local application logging settings from config.yaml."""
    data = read_config_yaml(path)
    _section(data, "logging")
    return logging_config(data, path)


def _deployment_host(value: object) -> tuple[str, bool]:
    """Return the stripped bind host and whether only this machine can reach it."""
    if not isinstance(value, str):
        raise ConfigError("deployment.host must be an IP address or hostname")
    host = value.strip()
    try:
        return host, ipaddress.ip_address(host).is_loopback
    except ValueError as exc:
        allowed_hostname_chars = "-.abcdefghijklmnopqrstuvwxyz0123456789"
        labels = host.split(".")
        if (
            not host
            or any(char not in allowed_hostname_chars for char in host.lower())
            or any(not label or label.startswith("-") or label.endswith("-") for label in labels)
        ):
            raise ConfigError("deployment.host must be an IP address or hostname") from exc
    return host, host == "localhost"


def _check_lan_access(deployment: dict, host_is_loopback: bool, path: str) -> None:
    if not isinstance(deployment["allow_unauthenticated_lan"], bool):
        raise ConfigError("deployment.allow_unauthenticated_lan must be true or false")
    # Refuse to bind a non-loopback interface with no authentication in front of the
    # otherwise-unauthenticated API, unless the operator explicitly opts in.
    if not host_is_loopback and not deployment["allow_unauthenticated_lan"]:
        if not (get_pin_lock_config(path)["enabled"] or get_api_key_config(path)["enabled"]):
            raise ConfigError(
                f"deployment.host {deployment['host']!r} is not loopback but no authentication "
                "is enabled. Enable pin_lock (or api_key), bind to 127.0.0.1, or set "
                "deployment.allow_unauthenticated_lan: true to override."
            )


def _deployment_port(value: object) -> int:
    message = "deployment.port must be an integer from 1 to 65535"
    if isinstance(value, bool):
        raise ConfigError(message)
    try:
        port = int(value)
    except (TypeError, ValueError) as exc:
        raise ConfigError(message) from exc
    if not 1 <= port <= 65535:
        raise ConfigError(message)
    return port


def _cors_origins(origins: object) -> list[str]:
    if not isinstance(origins, list) or not origins:
        raise ConfigError("deployment.cors_origins must be a non-empty list of HTTP origins")
    for origin in origins:
        _check_origin(origin)
    return [origin.rstrip("/") for origin in origins]


def _check_origin(origin: object) -> None:
    message = "deployment.cors_origins must contain HTTP(S) origins without paths"
    if not isinstance(origin, str):
        raise ConfigError(message)
    parsed = urlparse(origin)
    try:
        port = parsed.port
    except ValueError as exc:
        raise ConfigError(message) from exc
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.netloc
        or parsed.username
        or parsed.password
        or port is not None and not 1 <= port <= 65535
        or parsed.path not in {"", "/"}
        or parsed.params
        or parsed.query
        or parsed.fragment
    ):
        raise ConfigError(message)


def _allowed_hosts(allowed_hosts: object) -> list[str]:
    if not isinstance(allowed_hosts, list) or not all(
        isinstance(entry, str) and entry.strip() for entry in allowed_hosts
    ):
        raise ConfigError("deployment.allowed_hosts must be a list of hostnames")
    return [entry.strip() for entry in allowed_hosts]


def get_deployment_config(path: str = "config.yaml") -> dict:
    """Return the validated bind and CORS settings for ``python -m backend``."""
    data = read_config_yaml(path)

    defaults = {
        "host": "127.0.0.1",
        "port": 8000,
        "cors_origins": ["http://localhost:5173", "http://localhost:3000"],
        "allow_unauthenticated_lan": False,
        # Host header allowlist (anti-DNS-rebinding). Empty means "derive from host +
        # cors_origins + loopback", which covers every documented setup. Set it
        # explicitly — or to ["*"] — when reaching the app by an address neither the
        # bind host nor a CORS origin names, e.g. a container addressed by LAN IP.
        "allowed_hosts": [],
    }
    result = {**defaults, **_section(data, "deployment")}
    if "DEPLOYMENT_HOST" in os.environ:
        result["host"] = os.environ["DEPLOYMENT_HOST"]
    result["host"], host_is_loopback = _deployment_host(result["host"])
    _check_lan_access(result, host_is_loopback, path)
    result["port"] = _deployment_port(result["port"])
    result["cors_origins"] = _cors_origins(result["cors_origins"])
    result["allowed_hosts"] = _allowed_hosts(result["allowed_hosts"])
    return result


def get_cesium_ion_config(path: str = "config.yaml") -> dict:
    """Return the explicitly opt-in Cesium ion upload settings, without its token."""
    data = read_config_yaml(path)

    defaults = {
        "enabled": False,
        "api_url": "https://api.cesium.com/v1",
        "token_env": "CESIUM_ION_TOKEN",
        "timeout_seconds": 60,
        "allow_insecure_http": False,
    }
    result = {**defaults, **_checked(defaults, _section(data, "cesium_ion"), "cesium_ion.")}
    result["api_url"] = str(result["api_url"]).rstrip("/")
    result["token_env"] = str(result["token_env"])
    result["timeout_seconds"] = max(1, int(result["timeout_seconds"]))
    return result


def get_pin_lock_config(path: str = "config.yaml") -> dict:
    """Return the opt-in, single-user local PIN lock configuration.

    The PIN hash stays in the named environment variable, never in YAML.
    Enabled-but-unusable configuration is rejected at startup rather than
    accidentally exposing the app without a lock.
    """
    data = read_config_yaml(path)

    defaults = {"enabled": False, "pin_hash_env": "DRONE_MAPPING_PIN_HASH", "session_ttl": 28800}
    configured = data.get("pin_lock", {})
    if not isinstance(configured, dict):
        raise ConfigError("pin_lock must be a mapping")
    result = {**defaults, **configured}
    if not isinstance(result["enabled"], bool):
        raise ConfigError("pin_lock.enabled must be true or false")
    if not isinstance(result["pin_hash_env"], str) or not result["pin_hash_env"].strip():
        raise ConfigError("pin_lock.pin_hash_env must name an environment variable")
    if isinstance(result["session_ttl"], bool):
        raise ConfigError("pin_lock.session_ttl must be an integer of at least 60 seconds")
    try:
        result["session_ttl"] = int(result["session_ttl"])
    except (TypeError, ValueError) as exc:
        raise ConfigError("pin_lock.session_ttl must be an integer of at least 60 seconds") from exc
    if result["session_ttl"] < 60:
        raise ConfigError("pin_lock.session_ttl must be an integer of at least 60 seconds")
    if result["enabled"]:
        pin_hash = os.environ.get(result["pin_hash_env"])
        try:
            salt, digest = pin_hash.split("$", 1) if pin_hash else ("", "")
            if len(bytes.fromhex(salt)) != 16 or len(bytes.fromhex(digest)) != 64:
                raise ValueError
        except ValueError as exc:
            raise ConfigError(
                f"pin_lock requires {result['pin_hash_env']} to contain a valid scrypt hash"
            ) from exc
    return result


def get_api_key_config(path: str = "config.yaml") -> dict:
    """Return the optional automation key configuration for a PIN-locked app."""
    data = read_config_yaml(path)

    defaults = {"enabled": False, "key_hash_env": "DRONE_MAPPING_API_KEY_HASH"}
    configured = data.get("api_key", {})
    if not isinstance(configured, dict):
        raise ConfigError("api_key must be a mapping")
    result = {**defaults, **configured}
    if not isinstance(result["enabled"], bool):
        raise ConfigError("api_key.enabled must be true or false")
    if not isinstance(result["key_hash_env"], str) or not result["key_hash_env"].strip():
        raise ConfigError("api_key.key_hash_env must name an environment variable")
    if result["enabled"]:
        if not get_pin_lock_config(path)["enabled"]:
            raise ConfigError("api_key.enabled requires pin_lock.enabled")
        key_hash = os.environ.get(result["key_hash_env"])
        try:
            salt, digest = key_hash.split("$", 1) if key_hash else ("", "")
            if len(bytes.fromhex(salt)) != 16 or len(bytes.fromhex(digest)) != 64:
                raise ValueError
        except ValueError as exc:
            raise ConfigError(
                f"api_key requires {result['key_hash_env']} to contain a valid scrypt hash"
            ) from exc
    return result


def validate_config(path: str = "config.yaml") -> None:
    """Raise ConfigError at startup for a value that would otherwise fail mid-job."""
    load_config(path)
    for getter in (
        get_reconstruction_config,
        get_remote_worker_config,
        get_webodm_config,
        get_ingest_config,
        get_auto_import_config,
        get_tesla_config,
        get_render_config,
        get_upload_limits_config,
        get_browser_upload_config,
        get_backup_config,
        get_backup_schedule_config,
        get_logging_config,
        get_cesium_ion_config,
        get_deployment_config,
        get_pin_lock_config,
        get_api_key_config,
    ):
        getter(path)
