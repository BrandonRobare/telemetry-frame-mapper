from __future__ import annotations

import os
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

import yaml
from fastapi import APIRouter
from pydantic import BaseModel, Field, field_validator, model_validator

from ..core.config import (
    AppConfig,
    default_ingest_config,
    default_reconstruction_file_config,
    default_render_config,
    get_config,
    get_ingest_config,
    get_reconstruction_config,
    get_render_config,
    get_tesla_config,
    load_config,
    read_config_yaml,
    resolve_reconstruction_preset,
)
from ..response_schemas import AppSettings
from ..services import accelerator
from ..services.reconstruction.colmap import COLMAP_MATCHERS

router = APIRouter(prefix="/settings", tags=["settings"])

# Overridable for tests — point at a tmp file via monkeypatch.
CONFIG_PATH: str = "config.yaml"
_SETTINGS_MUTATION_LOCK = threading.RLock()

# ---------------------------------------------------------------------------
# The set of derived (read-only) field names that MUST NOT be settable via API.
# ---------------------------------------------------------------------------
_DERIVED_FIELDS = frozenset(
    name for name, fld in AppConfig.__dataclass_fields__.items() if not fld.init
)

# ---------------------------------------------------------------------------
# Pydantic section models
# ---------------------------------------------------------------------------


class GeneralSettings(BaseModel):
    model_config = {"extra": "forbid"}

    default_basemap: str | None = None
    target_crs: str | None = None
    imports_dir: str | None = None
    processed_dir: str | None = None
    exports_dir: str | None = None
    data_dir: str | None = None
    basemap_providers: list[dict] | None = None

    @field_validator("imports_dir", "processed_dir", "exports_dir", "data_dir")
    @classmethod
    def validate_storage_path(cls, v: str | None) -> str | None:
        if v is None:
            return v
        _reject_unsafe_storage_path(v)
        return v


class MissionSettings(BaseModel):
    """Mission defaults. Each drives AppConfig's footprint geometry (tan(fov / 2) times
    altitude) or a mission computation, so values that make those degenerate are refused:
    a FOV of 0 or 180 degrees, a non-positive or non-finite length, or an overlap/buffer
    fraction of 1 (zero spacing, or no usable battery range)."""

    model_config = {"extra": "forbid"}

    altitude_ft: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    fov_horizontal_deg: float | None = Field(default=None, ge=1, le=179)
    fov_vertical_deg: float | None = Field(default=None, ge=1, le=179)
    image_width_px: int | None = Field(default=None, gt=0)
    image_height_px: int | None = Field(default=None, gt=0)
    desired_side_overlap: float | None = Field(default=None, ge=0, lt=1)
    desired_forward_overlap: float | None = Field(default=None, ge=0, lt=1)
    lane_spacing_ft: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    default_video_fps: float | None = Field(default=None, ge=1, le=60)
    battery_range_m: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    mission_buffer_pct: float | None = Field(default=None, ge=0, lt=1)
    flight_log_match_tolerance_sec: float | None = Field(
        default=None, ge=0, allow_inf_nan=False
    )


class IngestSettings(BaseModel):
    model_config = {"extra": "forbid"}

    thumbnail_size_px: int | None = Field(default=None, gt=0)
    thumbnail_jpeg_quality: int | None = Field(default=None, ge=1, le=100)
    accepted_extensions: list[str] | None = None
    blur_threshold: float | None = None
    dark_threshold: float | None = None
    bright_threshold: float | None = None
    filter_zero_gps: bool | None = None


class PresetSettings(BaseModel):
    model_config = {"extra": "forbid"}

    iterations: int | None = Field(default=None, gt=0)
    max_gaussians: int | None = Field(default=None, gt=0)
    sh_degree: int | None = Field(default=None, ge=1, le=3)
    downscale_factor: int | None = Field(default=None, gt=0)


class PresetsSettings(BaseModel):
    model_config = {"extra": "forbid"}

    quick: PresetSettings | None = None
    full: PresetSettings | None = None


class ReconstructionSettings(BaseModel):
    model_config = {"extra": "forbid"}

    default_preset: str | None = None
    colmap_threads: int | None = Field(default=None, gt=0)
    sift_max_features: int | None = Field(default=None, gt=0)
    matcher: str | None = None
    camera_model: str | None = None
    single_camera: bool | None = None
    presets: PresetsSettings | None = None

    @field_validator("matcher")
    @classmethod
    def validate_matcher(cls, v: str | None) -> str | None:
        if v is not None and v not in COLMAP_MATCHERS:
            raise ValueError(f"matcher must be one of: {', '.join(COLMAP_MATCHERS)}")
        return v

    @field_validator("camera_model")
    @classmethod
    def validate_camera_model(cls, v: str | None) -> str | None:
        if v is not None and v not in {"PINHOLE", "SIMPLE_PINHOLE"}:
            raise ValueError("camera_model must be 'PINHOLE' or 'SIMPLE_PINHOLE'")
        return v

    @field_validator("default_preset")
    @classmethod
    def validate_default_preset(cls, v: str | None) -> str | None:
        if v is not None and v not in {"quick", "full"}:
            raise ValueError("default_preset must be 'quick' or 'full'")
        return v


class RenderSettings(BaseModel):
    model_config = {"extra": "forbid"}

    flythrough_fps: int | None = Field(default=None, ge=1, le=60)
    flythrough_width: int | None = Field(default=None, gt=0)
    flythrough_height: int | None = Field(default=None, gt=0)
    thumbnail_size_px: int | None = Field(default=None, gt=0)
    thumbnail_quality: int | None = Field(default=None, ge=1, le=100)
    lod_preview_ratio: float | None = Field(default=None, ge=0, le=1)
    lod_medium_ratio: float | None = Field(default=None, ge=0, le=1)


class SettingsPatch(BaseModel):
    """PATCH /settings body — all sections optional; unknown top-level keys → 422."""

    model_config = {"extra": "forbid"}

    general: GeneralSettings | None = None
    mission: MissionSettings | None = None
    ingest: IngestSettings | None = None
    reconstruction: ReconstructionSettings | None = None
    render: RenderSettings | None = None

    @model_validator(mode="before")
    @classmethod
    def reject_derived_fields(cls, data: Any) -> Any:
        """Reject any attempt to set derived/read-only fields."""
        if isinstance(data, dict):
            for section_key in ("general", "mission"):
                section = data.get(section_key)
                if isinstance(section, dict):
                    bad = _DERIVED_FIELDS & section.keys()
                    if bad:
                        raise ValueError(
                            f"The following fields are derived and read-only: {sorted(bad)}"
                        )
        return data


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _reject_unsafe_storage_path(value: str) -> None:
    stripped = value.strip()
    if not stripped:
        raise ValueError("storage paths cannot be empty")

    if stripped in {"/", "\\"}:
        raise ValueError("storage paths cannot point at root, home, or system directories")

    if stripped in {"~", "~/", "~\\"}:
        raise ValueError("storage paths cannot point at the home directory root")

    posix_path = PurePosixPath(stripped)
    blocked_posix = tuple(
        PurePosixPath(candidate)
        for candidate in ("/", "/etc", "/usr", "/bin", "/sbin", "/var", "/System", "/Windows")
    )
    if any(posix_path == blocked or blocked in posix_path.parents for blocked in blocked_posix):
        raise ValueError("storage paths cannot point at root, home, or system directories")

    path = Path(stripped).expanduser()
    try:
        resolved = path.resolve(strict=False)
    except OSError as exc:
        raise ValueError("storage path cannot be resolved") from exc

    home = Path.home().resolve()
    blocked = {
        home,
    }
    if resolved in blocked:
        raise ValueError("storage paths cannot point at root, home, or system directories")

    win_path = PureWindowsPath(stripped)
    win_text = stripped.replace("/", "\\").rstrip("\\").lower()
    if win_path.is_absolute():
        if win_path.parent == win_path or win_text.endswith(":"):
            raise ValueError("storage paths cannot point at a Windows drive root")
        blocked_windows = (
            "c:\\windows",
            "c:\\program files",
            "c:\\program files (x86)",
            "c:\\users",
        )
        # c:\users is matched exactly but NOT as a prefix: the Windows installer keeps
        # its data under %LOCALAPPDATA%, which lives inside a user profile. Sensitive
        # profile subdirectories are named individually below instead.
        if win_text in blocked_windows or any(
            win_text.startswith(prefix + "\\") for prefix in blocked_windows[:3]
        ):
            raise ValueError("storage paths cannot point at Windows system directories")

    _reject_sensitive_user_dir(resolved)


# Credential stores and auto-run locations. Pointing a storage root at one of these lets
# the app's own artifact writes land on keys or startup entries. Matched at any depth so
# "~/.ssh/keys" is rejected along with "~/.ssh".
_SENSITIVE_DIR_NAMES = frozenset(
    {".ssh", ".aws", ".gnupg", ".gcloud", ".azure", ".kube", ".docker", ".config"}
)
_SENSITIVE_DIR_SEGMENTS = (
    ("appdata", "roaming", "microsoft", "windows", "start menu", "programs", "startup"),
    ("library", "keychains"),
)


def _reject_sensitive_user_dir(resolved: Path) -> None:
    parts = [part.lower() for part in resolved.parts]
    if _SENSITIVE_DIR_NAMES.intersection(parts):
        raise ValueError("storage paths cannot point at credential or key directories")
    for segments in _SENSITIVE_DIR_SEGMENTS:
        window = len(segments)
        if any(
            tuple(parts[i : i + window]) == segments for i in range(len(parts) - window + 1)
        ):
            raise ValueError("storage paths cannot point at startup or keychain directories")


def _write_raw(path: str, data: dict) -> None:
    """Atomically replace config.yaml after its complete YAML reaches disk."""
    target = Path(path).resolve()  # through a symlink: replacing it would move relative folders
    temp_name: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=target.parent,
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as temp:
            temp_name = temp.name
            yaml.safe_dump(
                data, temp, default_flow_style=False, sort_keys=False, allow_unicode=True
            )
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp_name, target)
    finally:
        if temp_name:
            Path(temp_name).unlink(missing_ok=True)


def _mutate_raw(path: str, mutation: Callable[[dict], dict]) -> dict:
    """Serialize a managed read/merge/write and invalidate cached app settings."""
    with _SETTINGS_MUTATION_LOCK:
        updated = mutation(read_config_yaml(path))
        _write_raw(path, updated)
        get_config.cache_clear()
        return updated


def _deep_merge(base: dict, override: dict) -> dict:
    """Deep-merge override into base, returning a new dict."""
    result = dict(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def _build_full_response() -> dict:
    """Build the full GET /settings response from live config."""
    cfg = load_config(CONFIG_PATH)
    recon_cfg = get_reconstruction_config(CONFIG_PATH)
    ingest_cfg = get_ingest_config(CONFIG_PATH)
    render_cfg = get_render_config(CONFIG_PATH)

    # General + mission keys come from AppConfig init fields (exclude derived).
    general_keys = {
        "default_basemap",
        "target_crs",
        "imports_dir",
        "processed_dir",
        "exports_dir",
        "data_dir",
        "basemap_providers",
    }
    mission_keys = {
        "altitude_ft",
        "fov_horizontal_deg",
        "fov_vertical_deg",
        "image_width_px",
        "image_height_px",
        "desired_side_overlap",
        "desired_forward_overlap",
        "lane_spacing_ft",
        "default_video_fps",
        "battery_range_m",
        "mission_buffer_pct",
        "flight_log_match_tolerance_sec",
    }

    general = {k: getattr(cfg, k) for k in general_keys}
    mission = {k: getattr(cfg, k) for k in mission_keys}

    # The response must never echo preset names that were removed from the
    # v3 policy (#804): an old on-disk config.yaml keeps them forever, and
    # the UI cannot select what does not exist. Only known presets survive;
    # user-defined preset entries are not a feature of this release.
    known_presets = {"quick", "full"}
    presets = recon_cfg.get("presets")
    if isinstance(presets, dict):
        # Report the value this host will actually train with, not the bare
        # cross-platform default: an omitted field (e.g. quick.iterations on
        # Metal, #820) is filled by accelerator policy before it ever reaches
        # the UI, so the settings page can't display a number that doesn't
        # match what a job would run with.
        accelerator_kind = accelerator.detect().kind
        presets = {
            name: resolve_reconstruction_preset(name, accelerator_kind, CONFIG_PATH)
            for name in known_presets
            if name in presets
        }
    recon = {**recon_cfg, "presets": presets} if isinstance(presets, dict) else recon_cfg

    return {
        "general": general,
        "mission": mission,
        "ingest": ingest_cfg,
        "reconstruction": recon,
        "render": render_cfg,
        # Shown only: PATCH refuses this section and reset leaves it alone.
        "tesla": {"media_roots": get_tesla_config(CONFIG_PATH)["media_roots"]},
    }


def _section_to_dict(section_model: BaseModel) -> dict:
    """Convert a Pydantic section model to a dict with only non-None values."""
    return {k: v for k, v in section_model.model_dump().items() if v is not None}


def _reconstruction_patch(section: BaseModel) -> dict:
    """The reconstruction keys a PATCH body sets, presets included."""
    patch = {}
    for key in (
        "default_preset",
        "colmap_threads",
        "sift_max_features",
        "matcher",
        "camera_model",
        "single_camera",
    ):
        val = getattr(section, key)
        if val is not None:
            patch[key] = val
    if section.presets is not None:
        presets_patch = {}
        for preset_name in ("quick", "full"):
            preset_section = getattr(section.presets, preset_name)
            if preset_section is not None:
                preset_vals = _section_to_dict(preset_section)
                if preset_vals:
                    presets_patch[preset_name] = preset_vals
        if presets_patch:
            patch["presets"] = presets_patch
    return patch


def _settings_override(body: SettingsPatch) -> dict:
    """Turn the validated PATCH sections into the config.yaml keys to merge."""
    # general and mission live at the top level of config.yaml; the rest are nested.
    override: dict = {}
    for section in (body.general, body.mission):
        if section is not None:
            override.update(_section_to_dict(section))
    for name, section, to_dict in (
        ("ingest", body.ingest, _section_to_dict),
        ("reconstruction", body.reconstruction, _reconstruction_patch),
        ("render", body.render, _section_to_dict),
    ):
        if section is not None and (patch := to_dict(section)):
            override[name] = patch
    return override


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.get("", responses={200: {"model": AppSettings}})
def get_settings() -> dict:
    """Return the current configuration."""
    return _build_full_response()


@router.patch("", responses={200: {"model": AppSettings}})
def patch_settings(body: SettingsPatch) -> dict:
    """Deep-merge the partial body into config.yaml and return the full config."""
    override = _settings_override(body)
    with _SETTINGS_MUTATION_LOCK:
        _mutate_raw(CONFIG_PATH, lambda raw: _deep_merge(raw, override))
        return _build_full_response()


@router.post("/reset", responses={200: {"model": AppSettings}})
def reset_settings() -> dict:
    """Restore the settings this API manages to their defaults, and return the full config.

    Only the sections exposed by this router are reset. Security- and deployment-critical
    sections it never surfaces — ``deployment``, ``pin_lock``, ``api_key``, ``logging``,
    ``webodm``, ``remote_worker``, ``auto_import``, ``backup`` — are preserved verbatim.
    Resetting them here would silently disable the PIN lock on the next restart.
    """
    cfg = AppConfig()
    init_fields = {name for name, fld in AppConfig.__dataclass_fields__.items() if fld.init}
    # data_dir also says where the database is: resetting it would open an empty one.
    app_defaults = {name: getattr(cfg, name) for name in init_fields - {"data_dir"}}

    recon_defaults = default_reconstruction_file_config()
    ingest_defaults = default_ingest_config()
    render_defaults = default_render_config()

    def reset(raw: dict) -> dict:
        return {
            **raw,
            **app_defaults,
            "reconstruction": recon_defaults,
            "ingest": ingest_defaults,
            "render": render_defaults,
        }

    with _SETTINGS_MUTATION_LOCK:
        _mutate_raw(CONFIG_PATH, reset)
        return _build_full_response()
