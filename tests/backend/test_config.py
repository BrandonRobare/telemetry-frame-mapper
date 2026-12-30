from __future__ import annotations

import builtins
import locale
import logging
import os
from pathlib import Path

import pytest
import yaml

from backend.core import config as config_module
from backend.core.config import load_config

ROOT = Path(__file__).resolve().parents[2]


def test_load_config_defaults():
    cfg = load_config("config.yaml")
    assert cfg.altitude_ft == 200
    assert cfg.altitude_m == pytest.approx(60.96, abs=0.1)
    assert cfg.fov_horizontal_deg == 83
    assert cfg.target_crs == "EPSG:32617"


def test_lane_spacing_m():
    cfg = load_config("config.yaml")
    assert cfg.lane_spacing_m == pytest.approx(32.25, abs=1.0)


def test_ground_dimensions():
    cfg = load_config("config.yaml")
    assert cfg.ground_width_m == pytest.approx(107.5, abs=2.0)
    assert cfg.ground_height_m == pytest.approx(60.8, abs=2.0)


def test_get_reconstruction_config_defaults():
    from backend.core.config import get_reconstruction_config
    cfg = get_reconstruction_config()
    assert "presets" in cfg
    assert "quick" in cfg["presets"]
    assert "full" in cfg["presets"]
    assert cfg["presets"]["quick"]["iterations"] == 1000
    assert cfg["presets"]["full"]["iterations"] == 30000
    assert cfg["colmap_threads"] == 8
    assert cfg["sift_max_features"] == 8192
    assert cfg["single_camera"] is True
    assert cfg["dense_rerun"] == {
        "min_weak_run_frames": 2,
        "high_reprojection_error_px": 2.0,
        "context_frames": 1,
    }


def test_get_reconstruction_config_preset_values():
    from backend.core.config import get_reconstruction_config
    cfg = get_reconstruction_config()
    quick = cfg["presets"]["quick"]
    assert quick["iterations"] == 1000
    full = cfg["presets"]["full"]
    assert full["iterations"] == 30000


def test_resolve_reconstruction_preset_applies_metal_policy_without_changing_cuda(tmp_path):
    from backend.core.config import resolve_reconstruction_preset

    path = tmp_path / "missing.yaml"
    cuda = resolve_reconstruction_preset("quick", "cuda", str(path))
    metal = resolve_reconstruction_preset("quick", "metal", str(path))

    assert cuda == {
        "iterations": 1000,
        "max_gaussians": 350000,
        "sh_degree": 1,
        "downscale_factor": 4,
    }
    assert metal["iterations"] == 1250
    assert metal["max_gaussians"] == cuda["max_gaussians"]
    assert metal["sh_degree"] == cuda["sh_degree"]
    assert metal["downscale_factor"] == cuda["downscale_factor"]


def test_default_file_config_omits_accelerator_managed_values() -> None:
    from backend.core.config import default_reconstruction_file_config

    config = default_reconstruction_file_config()

    assert "iterations" not in config["presets"]["quick"]
    assert config["presets"]["quick"]["max_gaussians"] == 350000


def test_resolve_reconstruction_preset_keeps_operator_values_above_metal_policy(tmp_path):
    from backend.core.config import resolve_reconstruction_preset

    path = tmp_path / "config.yaml"
    path.write_text(
        "reconstruction:\n"
        "  presets:\n"
        "    quick:\n"
        "      iterations: 1000\n"
        "      max_gaussians: 456789\n"
        "      sh_degree: 3\n",
        encoding="utf-8",
    )

    resolved = resolve_reconstruction_preset("quick", "metal", str(path))

    assert resolved["iterations"] == 1000
    assert resolved["max_gaussians"] == 456789
    assert resolved["sh_degree"] == 3
    assert resolved["downscale_factor"] == 4


def test_resolve_reconstruction_preset_ignores_retired_preset_keys(tmp_path):
    from backend.core.config import resolve_reconstruction_preset

    path = tmp_path / "config.yaml"
    path.write_text(
        "reconstruction:\n"
        "  presets:\n"
        "    quick:\n"
        "      max_frames: 500\n"
        "      exhaustive_matching: false\n"
        "      sh_degree: 3\n",
        encoding="utf-8",
    )

    resolved = resolve_reconstruction_preset("quick", "metal", str(path))

    assert "max_frames" not in resolved
    assert "exhaustive_matching" not in resolved
    assert resolved["sh_degree"] == 3


def test_resolve_reconstruction_preset_rejects_unknown_preset(tmp_path):
    from backend.core.config import resolve_reconstruction_preset

    with pytest.raises(KeyError, match="Unknown reconstruction preset"):
        resolve_reconstruction_preset("missing", "metal", str(tmp_path / "missing.yaml"))


def test_preset_keys_all_reach_the_trainer():
    """A preset key nothing consumes is dead config that looks live (#667, #776).

    Every preset key must name a TrainerConfig field, which is what
    ``TrainerConfig.from_preset`` applies. No exemptions: a key that is not a
    trainer hyperparameter is read by nothing and must not be surfaced.
    """
    from dataclasses import fields

    from backend.core.config import get_reconstruction_config
    from backend.services.splat_trainer import TrainerConfig

    consumed = {f.name for f in fields(TrainerConfig)}
    for name, preset in get_reconstruction_config()["presets"].items():
        assert not set(preset) - consumed, f"preset {name} has keys nothing reads"


def test_get_backup_config_reads_only_configured_destinations(tmp_path):
    from backend.core.config import get_backup_config

    path = tmp_path / "config.yaml"
    path.write_text(
        "backup:\n  local_destinations:\n    - E:/telemetry-backups\n"
        "  rclone_remote: archive:telemetry\n"
    )

    assert get_backup_config(str(path)) == {
        "local_destinations": ["E:/telemetry-backups"],
        "rclone_remote": "archive:telemetry",
    }


def test_deployment_config_defaults_to_loopback_and_local_frontends(tmp_path):
    from backend.core.config import get_deployment_config

    assert get_deployment_config(str(tmp_path / "missing.yaml")) == {
        "host": "127.0.0.1",
        "port": 8000,
        "cors_origins": ["http://localhost:5173", "http://localhost:3000"],
        "allow_unauthenticated_lan": False,
        "allowed_hosts": [],
    }


def test_deployment_config_accepts_explicit_lan_bind_and_origins(tmp_path):
    from backend.core.config import get_deployment_config

    path = tmp_path / "config.yaml"
    path.write_text(
        "deployment:\n"
        "  host: 192.168.1.50\n"
        "  port: '8080'\n"
        "  allow_unauthenticated_lan: true\n"
        "  cors_origins:\n"
        "    - http://192.168.1.50:5173/\n"
    )

    assert get_deployment_config(str(path)) == {
        "host": "192.168.1.50",
        "port": 8080,
        "cors_origins": ["http://192.168.1.50:5173"],
        "allow_unauthenticated_lan": True,
        "allowed_hosts": [],
    }


def test_deployment_config_refuses_lan_bind_without_auth(tmp_path):
    from backend.core.config import get_deployment_config

    path = tmp_path / "config.yaml"
    path.write_text("deployment:\n  host: 0.0.0.0\n")

    with pytest.raises(ValueError, match="not loopback but no authentication"):
        get_deployment_config(str(path))


def test_deployment_config_lan_bind_allowed_with_pin_lock(tmp_path, monkeypatch):
    from backend.core.config import get_deployment_config
    from backend.services.share_links import hash_password

    path = tmp_path / "config.yaml"
    path.write_text(
        "deployment:\n  host: 192.168.1.50\n"
        "pin_lock:\n  enabled: true\n  pin_hash_env: TEST_PIN_HASH\n"
    )
    monkeypatch.setenv("TEST_PIN_HASH", hash_password("1234"))

    assert get_deployment_config(str(path))["host"] == "192.168.1.50"


@pytest.mark.parametrize(
    "deployment",
    [
        "host: http://bad.example",
        "host: true",
        "port: 0",
        "cors_origins: ['*']",
        "cors_origins: ['http://example.test/path']",
        "cors_origins: ['http://user@example.test']",
        "cors_origins: ['http://example.test:99999']",
    ],
)
def test_deployment_config_rejects_invalid_values(tmp_path, deployment):
    from backend.core.config import get_deployment_config

    path = tmp_path / "config.yaml"
    path.write_text(f"deployment:\n  {deployment}\n")

    with pytest.raises(ValueError, match="deployment"):
        get_deployment_config(str(path))


# --- one validated loader (#966) ---------------------------------------------


def _write(tmp_path, text: str) -> str:
    path = tmp_path / "config.yaml"
    path.write_text(text, encoding="utf-8")
    return str(path)


def _use_cp1252(monkeypatch) -> None:
    """Behave like Windows: text files opened without an encoding are read as cp1252."""
    real_open = builtins.open

    def windows_open(file, mode="r", buffering=-1, encoding=None, *args, **kwargs):
        if "b" not in mode and encoding is None:
            encoding = "cp1252"
        return real_open(file, mode, buffering, encoding, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", windows_open)
    monkeypatch.setattr(locale, "getpreferredencoding", lambda do_setlocale=True: "cp1252")


def test_shipped_config_is_valid():
    config_module.validate_config(str(ROOT / "config.yaml"))


def test_list_top_level_is_rejected(tmp_path):
    path = _write(tmp_path, "- imports_dir: ./imports\n")

    with pytest.raises(config_module.ConfigError, match="config.yaml must contain .*not a list"):
        load_config(path)


@pytest.mark.parametrize("text", ["", "# only a comment\n", "{}\n"])
def test_empty_config_uses_the_defaults(tmp_path, text):
    path = _write(tmp_path, text)

    config_module.validate_config(path)
    assert load_config(path).altitude_ft == 200


def test_non_ascii_path_round_trips_under_a_cp1252_locale(tmp_path, monkeypatch):
    _use_cp1252(monkeypatch)
    path = _write(tmp_path, "imports_dir: ./Flüge\n")

    assert load_config(path).imports_dir == str(tmp_path / "Flüge")


def test_config_saved_in_the_system_encoding_still_loads(tmp_path, monkeypatch):
    _use_cp1252(monkeypatch)
    path = tmp_path / "config.yaml"
    path.write_bytes("imports_dir: ./Flüge\n".encode("cp1252"))

    assert load_config(str(path)).imports_dir == str(tmp_path / "Flüge")


def test_undecodable_config_is_rejected_by_name(tmp_path, monkeypatch):
    monkeypatch.setattr(locale, "getpreferredencoding", lambda do_setlocale=True: "utf-8")
    path = tmp_path / "config.yaml"
    path.write_bytes(b"imports_dir: ./Z\xfcrich\n")

    with pytest.raises(config_module.ConfigError, match="config.yaml must be saved as UTF-8"):
        load_config(str(path))


def test_folder_garbled_by_an_earlier_version_stays_in_use(tmp_path, monkeypatch, caplog):
    """An upgrade must not lose files stored while the name was misread (Windows)."""
    _use_cp1252(monkeypatch)
    monkeypatch.setattr(logging.getLogger("backend"), "propagate", True)
    config_module._warn_once.cache_clear()
    path = _write(tmp_path, "exports_dir: ./Flüge\n")
    garbled = tmp_path / "FlÃ¼ge"
    garbled.mkdir()

    assert load_config(path).exports_dir == str(garbled)
    assert "exports_dir" in caplog.text

    (tmp_path / "Flüge").mkdir()
    assert load_config(path).exports_dir == str(tmp_path / "Flüge")


def test_yaml_syntax_error_gives_the_line_without_quoting_it(tmp_path):
    path = _write(tmp_path, "altitude_ft: 200\napi_token: hunter2: oops\n")

    with pytest.raises(config_module.ConfigError, match="not valid YAML at line 2") as error:
        load_config(path)

    assert "hunter2" not in str(error.value)
    assert error.value.__suppress_context__


@pytest.mark.parametrize(
    ("text", "key"),
    [
        ("altitude_ft: high", "altitude_ft"),
        ("altitude_ft: true", "altitude_ft"),
        ("altitude_ft: .nan", "altitude_ft"),
        ("data_dir: [a]", "data_dir"),
        ("basemap_providers: osm", "basemap_providers"),
        ("basemap_providers: [osm]", "basemap_providers"),
        ("ingest: fast", "ingest"),
        ("ingest: {blur_threshold: hunter2}", "ingest.blur_threshold"),
        ("ingest: {accepted_extensions: .jpg}", "ingest.accepted_extensions"),
        ("ingest: {filter_zero_gps: maybe}", "ingest.filter_zero_gps"),
        ("render: [1]", "render"),
        ("upload_limits: {srt_max_bytes: 10MB}", "upload_limits.srt_max_bytes"),
        ("browser_uploads: big", "browser_uploads"),
        ("reconstruction: quick", "reconstruction"),
        ("reconstruction: {dense_rerun: 1}", "reconstruction.dense_rerun"),
        ("reconstruction: {presets: quick}", "reconstruction.presets"),
        ("reconstruction: {presets: {quick: 5}}", "reconstruction.presets.quick"),
        (
            "reconstruction: {presets: {full: {iterations: many}}}",
            "reconstruction.presets.full.iterations",
        ),
        (
            "reconstruction: {camera_profiles: [{calibration_params: [x]}]}",
            "reconstruction.camera_profiles",
        ),
        ("remote_worker: on-please", "remote_worker"),
        ("remote_worker: {timeout_seconds: soon}", "remote_worker.timeout_seconds"),
        ("webodm: 'yes please'", "webodm"),
        ("cesium_ion: [1]", "cesium_ion"),
        ("auto_import: {roots: /cards}", "auto_import.roots"),
        ("backup: {local_destinations: /backups}", "backup.local_destinations"),
        ("backup: {schedule: daily}", "backup.schedule"),
        ("logging: loud", "logging"),
        ("deployment: lan", "deployment"),
        ("pin_lock: '***REDACTED***'", "pin_lock"),
        ("api_key: '***REDACTED***'", "api_key"),
    ],
)
def test_invalid_value_fails_with_a_message_naming_the_key(tmp_path, text, key):
    path = _write(tmp_path, text + "\n")

    with pytest.raises(config_module.ConfigError) as error:
        config_module.validate_config(path)

    assert str(error.value).startswith(f"{key} ")
    assert "hunter2" not in str(error.value)


def test_harmless_oddities_keep_working(tmp_path):
    path = _write(
        tmp_path,
        "altitude_ft: '150'\n"
        "rth_altitude_ft:\n"
        "my_note: hello\n"
        "thumbnail_size_px: big\n"  # a setting of earlier versions
        "logging: false\n"
        "ingest:\n"
        "render:\n  flythrough_fps: '24'\n  flythrough_width:\n  extra: 1\n"
        "reconstruction:\n  presets:\n    quick:\n    mine: 3\n    full: {max_frames: 5}\n"
        "webodm: {enabled: 'false', timeout_seconds: '5'}\n"
        "remote_worker: false\n"
        "backup:\n  schedule:\n",
    )

    config_module.validate_config(path)

    config = load_config(path)
    assert (config.altitude_ft, config.rth_altitude_ft) == (150, 100)
    render = config_module.get_render_config(path)
    assert (render["flythrough_fps"], render["flythrough_width"], render["extra"]) == (24, 1920, 1)
    assert config_module.get_ingest_config(path) == config_module.default_ingest_config()
    presets = config_module.get_reconstruction_config(path)["presets"]
    assert presets["quick"]["iterations"] == 1000
    assert presets["mine"] == 3
    assert "max_frames" not in presets["full"]
    webodm = config_module.get_webodm_config(path)
    assert (webodm["enabled"], webodm["timeout_seconds"]) == (False, 5)


def test_rewrite_within_one_clock_tick_is_seen(tmp_path):
    path = _write(tmp_path, "altitude_ft: 100\n")
    stamp = os.stat(path)
    assert load_config(path).altitude_ft == 100

    _write(tmp_path, "altitude_ft: 300\n")
    os.utime(path, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))

    assert load_config(path).altitude_ft == 300


def test_callers_cannot_change_the_cached_config(tmp_path):
    path = _write(tmp_path, "ingest: {accepted_extensions: [.jpg]}\n")

    config_module.get_ingest_config(path)["accepted_extensions"].append(".exe")
    config_module.read_config_yaml(path)["ingest"].clear()

    assert config_module.get_ingest_config(path)["accepted_extensions"] == [".jpg"]


def test_relative_folders_resolve_beside_the_config_file(tmp_path, monkeypatch):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    path = _write(tmp_path, "exports_dir: ./out\n")
    monkeypatch.chdir(elsewhere)

    config = load_config(path)

    assert config.exports_dir == str(tmp_path / "out")
    assert config.data_dir == str(tmp_path / "data")


def test_symlinked_config_keeps_the_folders_it_had(tmp_path, monkeypatch):
    app, real = tmp_path / "app", tmp_path / "real"
    app.mkdir()
    real.mkdir()
    _write(real, "exports_dir: ./out\n")
    (app / "config.yaml").symlink_to(real / "config.yaml")
    monkeypatch.chdir(app)

    config = load_config("config.yaml")

    assert Path(config.exports_dir) == real / "out"
    assert Path(config.data_dir) == app / "data"


def test_blank_folder_uses_the_default_unless_the_old_none_folder_exists(tmp_path):
    path = _write(tmp_path, "exports_dir:\n")
    assert load_config(path).exports_dir == str(tmp_path / "exports")

    (tmp_path / "None").mkdir()  # earlier versions turned a blank value into this name
    assert load_config(path).exports_dir == str(tmp_path / "None")


def test_dji_key_path_resolves_beside_the_config_then_the_working_directory(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("DJI_API_KEY", raising=False)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    path = _write(tmp_path, "dji_api_key_path: dji.txt\n")
    assert config_module.get_dji_api_key(path) is None

    (elsewhere / "dji.txt").write_text("from-cwd\n", encoding="utf-8")
    assert config_module.get_dji_api_key(path) == "from-cwd"

    (tmp_path / "dji.txt").write_text("beside-config\n", encoding="utf-8")
    assert config_module.get_dji_api_key(path) == "beside-config"


def test_processed_dir_change_waits_for_a_restart(tmp_path, monkeypatch):
    path = _write(tmp_path, yaml.safe_dump({"processed_dir": "./new", "exports_dir": "./out"}))
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(config_module, "_served_processed_dir", str(tmp_path / "served"))

    running = load_config()

    assert running.processed_dir == str(tmp_path / "served")
    assert Path(running.exports_dir) == tmp_path / "out"
    assert load_config(path).processed_dir == str(tmp_path / "new")  # what Settings shows
