from __future__ import annotations

import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from backend.db.models import Reconstruction
from backend.db.models import Session as SessionModel
from backend.services.potree_export import export_potree
from tests.conftest import set_router_config


def _db(client):
    from backend.main import app

    return app.state.test_db_session


def _completed_reconstruction(client, pointcloud_path: Path | None = None):
    db = _db(client)
    session = SessionModel(name="S", folder_path=".")
    db.add(session)
    db.commit()
    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        pointcloud_path=str(pointcloud_path) if pointcloud_path else None,
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)
    return rec


def test_potree_export_makes_a_missing_point_cloud(client, tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    splat = exports_dir / "splat.ply"
    splat.parent.mkdir()
    splat.write_bytes(b"ply")
    set_router_config(monkeypatch, lambda: type("Cfg", (), {
        "exports_dir": str(exports_dir), "processed_dir": str(tmp_path / "processed"),
    })())
    downloads = "backend.routers.reconstruction.downloads"
    monkeypatch.setattr(
        f"{downloads}._export_point_cloud",
        lambda _colmap, _splat, target, laz_backend: target.write_bytes(b"LAS"),
    )
    convert = MagicMock(return_value=tmp_path / "potree" / "metadata.json")
    monkeypatch.setattr("backend.services.potree_export.export_potree", convert)
    rec = _completed_reconstruction(client)
    source = exports_dir / str(rec.id) / "pointcloud.las"
    source.parent.mkdir()

    # Nothing to make it from: that is said, and no conversion starts.
    assert client.post(f"/reconstruction/{rec.id}/potree").status_code == 404
    convert.assert_not_called()

    rec.colmap_dir, rec.splat_path = str(tmp_path / "colmap"), str(splat)
    _db(client).commit()
    assert client.post(f"/reconstruction/{rec.id}/potree").status_code == 200
    assert source.read_bytes() == b"LAS"
    assert convert.call_args.args[0] == source


def test_potree_export_runs_converter_and_returns_metadata(client, tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    source = exports_dir / "1" / "pointcloud.las"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"LAS")
    set_router_config(monkeypatch, lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})(),
    )
    monkeypatch.setattr(
        "backend.services.potree_export.get_config",
        lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})(),
    )

    calls = []

    def fake_run(command, **_kwargs):
        calls.append(command)
        Path(command[-1]).joinpath("metadata.json").write_text("{}", encoding="utf-8")
        return type("Result", (), {"returncode": 0, "stdout": "", "stderr": ""})()

    monkeypatch.setattr(
        "backend.services.potree_export.shutil.which",
        lambda name: "converter" if name == "PotreeConverter" else None,
    )
    monkeypatch.setattr("backend.services.potree_export.subprocess.run", fake_run)
    rec = _completed_reconstruction(client, source)

    response = client.post(f"/reconstruction/{rec.id}/potree")

    assert response.status_code == 200
    assert Path(response.json()["metadata_path"]).is_file()
    [command] = calls
    assert command[:3] == ["converter", str(source), "-o"]
    # The converter writes into a staging folder with the final folder's name.
    assert Path(command[3]).name == "potree"
    assert Path(command[3]) != exports_dir / str(rec.id) / "potree"
    assert [p.name for p in (exports_dir / str(rec.id)).iterdir() if p.is_dir()] == ["potree"]


def test_potree_export_reports_missing_converter(client, tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    source = exports_dir / "1" / "pointcloud.las"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"LAS")
    set_router_config(monkeypatch, lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})(),
    )
    monkeypatch.setattr(
        "backend.services.potree_export.get_config",
        lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})(),
    )
    monkeypatch.delenv("POTREE_CONVERTER", raising=False)
    monkeypatch.setattr("backend.services.potree_export.shutil.which", lambda _name: None)
    rec = _completed_reconstruction(client, source)

    response = client.post(f"/reconstruction/{rec.id}/potree")

    assert response.status_code == 422
    assert "POTREE_CONVERTER" in response.json()["detail"]


def test_potree_route_derives_output_from_persisted_id(tmp_path, monkeypatch):
    from backend.routers.reconstruction.downloads import generate_potree_export

    source = tmp_path / "pointcloud.las"
    source.write_bytes(b"LAS")
    rec = SimpleNamespace(id=7, pointcloud_path=str(source))
    artifact_path = MagicMock(return_value=tmp_path)
    monkeypatch.setattr(
        "backend.routers.reconstruction.downloads._reconstruction_artifact_path",
        artifact_path,
    )
    monkeypatch.setattr(
        "backend.routers.reconstruction.downloads._safe_export_http_path", lambda path: path
    )
    monkeypatch.setattr(
        "backend.services.potree_export.export_potree",
        lambda _source, output: output / "metadata.json",
    )

    generate_potree_export(rec)

    artifact_path.assert_called_once_with(rec.id, "potree")


def test_potree_export_rejects_paths_outside_exports(tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    source = exports_dir / "pointcloud.las"
    source.parent.mkdir()
    source.write_bytes(b"LAS")
    monkeypatch.setattr(
        "backend.services.potree_export.get_config",
        lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})(),
    )

    from backend.services.potree_export import export_potree

    for output_dir in (
        exports_dir / ".." / "outside" / "potree",
        exports_dir.parent / "exports-other" / "potree",
    ):
        with pytest.raises(ValueError, match="inside the exports directory"):
            export_potree(source, output_dir)


def test_potree_export_reports_a_missing_source_without_its_path(tmp_path, monkeypatch):
    from backend.services.potree_export import export_potree

    monkeypatch.setattr(
        "backend.services.potree_export.get_config",
        lambda: SimpleNamespace(exports_dir=str(tmp_path)),
    )
    with pytest.raises(ValueError, match="^LAS point cloud file not found on disk$"):
        export_potree(tmp_path / "gone.las", tmp_path / "potree")


def _potree_paths(tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    exports_dir.mkdir()
    source = exports_dir / "pointcloud.las"
    source.write_bytes(b"LAS")
    monkeypatch.setattr(
        "backend.services.potree_export.get_config",
        lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})(),
    )
    monkeypatch.setattr("backend.services.potree_export._converter_path", lambda: "converter")
    return source, exports_dir / "potree"


@pytest.mark.parametrize("failure", ["exit code", "hang"])
def test_failed_potree_conversion_publishes_nothing_and_can_be_retried(
    tmp_path, monkeypatch, failure
):
    source, output_dir = _potree_paths(tmp_path, monkeypatch)
    # A folder left without metadata.json is a dead conversion, not a result.
    output_dir.mkdir()
    (output_dir / "octree.bin").write_bytes(b"stale")
    good = False

    def fake_run(command, *, timeout, **_kwargs):
        assert timeout > 0
        Path(command[-1]).mkdir(parents=True, exist_ok=True)
        Path(command[-1], "metadata.json").write_text("{}", encoding="utf-8")
        if not good and failure == "hang":
            raise subprocess.TimeoutExpired(command, timeout)
        return subprocess.CompletedProcess(command, 0 if good else 1, "", "boom")

    monkeypatch.setattr("backend.services.potree_export.subprocess.run", fake_run)

    with pytest.raises(RuntimeError, match="PotreeConverter"):
        export_potree(source, output_dir)
    assert not (output_dir / "metadata.json").exists()
    assert not list(output_dir.parent.glob(".potree*"))

    good = True
    assert export_potree(source, output_dir) == output_dir / "metadata.json"
    assert not (output_dir / "octree.bin").exists()
