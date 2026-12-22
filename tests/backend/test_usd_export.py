from __future__ import annotations

import json
import os
import stat
import sys
import zipfile
from pathlib import Path
from unittest.mock import patch

import pytest

import backend.routers.export as export_router
from backend.db.models import Reconstruction
from backend.db.models import Session as SessionModel


def _db(client):
    from backend.main import app

    return app.state.test_db_session


def _complete_mesh_reconstruction(client, exports_dir: Path, *, obj_path: Path | None = None):
    db = _db(client)
    session = SessionModel(name="S", folder_path=str(exports_dir))
    db.add(session)
    db.commit()
    db.refresh(session)
    obj_path = obj_path or exports_dir / "source" / "mesh.obj"
    glb_path = exports_dir / "source" / "mesh.glb"
    obj_path.parent.mkdir(parents=True, exist_ok=True)
    if not obj_path.exists():
        obj_path.write_text("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", encoding="utf-8")
    glb_path.parent.mkdir(parents=True, exist_ok=True)
    glb_path.write_bytes(b"glb")
    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        frames_used=1,
        mesh_glb_path=str(glb_path),
        mesh_obj_path=str(obj_path),
        geo_transform=json.dumps({
            "scale": 2.0,
            "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            "translation": [3, 4, 5],
            "utm_zone": "17N",
            "utm_origin": [500000, 4000000],
        }),
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)
    return rec


def test_usd_handoff_contains_real_mesh_and_georeferencing(client, tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    monkeypatch.setattr(
        export_router, "get_config", lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})()
    )
    rec = _complete_mesh_reconstruction(client, exports_dir)

    response = client.get(f"/export/reconstructions/{rec.id}/usd")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/zip")
    bundle_path = exports_dir / str(rec.id) / f"mesh_{rec.id}_usd_handoff.zip"
    with zipfile.ZipFile(bundle_path) as bundle:
        assert set(bundle.namelist()) == {
            "mesh.usda", "mesh.usd.georef.json", "source/mesh.obj", "source/mesh.glb"
        }
        usda = bundle.read("mesh.usda").decode()
        metadata = json.loads(bundle.read("mesh.usd.georef.json"))
    assert usda.startswith("#usda 1.0")
    assert 'def Mesh "ReconstructionMesh"' in usda
    assert "point3f[] points = [(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)]" in usda
    assert "int[] faceVertexIndices = [0, 1, 2]" in usda
    assert metadata["geo_transform"]["utm_zone"] == "17N"
    assert "without an accuracy claim" in metadata["accuracy"]


@pytest.mark.parametrize("root_spelling", ["symlink", "parent_component"])
def test_usd_handoff_accepts_configured_root_spelling(client, tmp_path, monkeypatch, root_spelling):
    real = tmp_path / "actual-exports"
    real.mkdir()
    if root_spelling == "symlink":
        configured = tmp_path / "exports-link"
        configured.symlink_to(real, target_is_directory=True)
    else:
        intermediate = tmp_path / "intermediate"
        intermediate.mkdir()
        configured = intermediate / ".." / "actual-exports"
    monkeypatch.setattr(
        export_router, "get_config", lambda: type("Cfg", (), {"exports_dir": str(configured)})()
    )
    rec = _complete_mesh_reconstruction(client, real)
    response = client.get(f"/export/reconstructions/{rec.id}/usd")
    assert response.status_code == 200
    assert (real / str(rec.id) / f"mesh_{rec.id}_usd_handoff.zip").is_file()
    with zipfile.ZipFile(real / str(rec.id) / f"mesh_{rec.id}_usd_handoff.zip") as bundle:
        assert bundle.read("source/mesh.obj").startswith(b"v 0 0 0")


def test_usd_handoff_crash_mid_write_keeps_previous_bundle(client, tmp_path, monkeypatch):
    """A crash while rebuilding the handoff ZIP must leave the previous one intact (#641)."""
    exports_dir = tmp_path / "exports"
    monkeypatch.setattr(
        export_router, "get_config", lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})()
    )
    rec = _complete_mesh_reconstruction(client, exports_dir)
    assert client.get(f"/export/reconstructions/{rec.id}/usd").status_code == 200
    bundle_path = exports_dir / str(rec.id) / f"mesh_{rec.id}_usd_handoff.zip"
    good = bundle_path.read_bytes()

    with patch(
        "backend.routers.export.zipfile.ZipFile.write", side_effect=OSError("disk full")
    ):
        response = client.get(f"/export/reconstructions/{rec.id}/usd")

    assert response.status_code == 422
    assert bundle_path.read_bytes() == good
    with zipfile.ZipFile(bundle_path) as bundle:
        assert bundle.testzip() is None
    assert not list(bundle_path.parent.glob("*.tmp"))


def test_usda_crash_mid_write_keeps_previous_mesh(tmp_path):
    """A failed usda replace must not destroy the mesh.usda already on disk (#641)."""
    from backend.services.usd_export import write_usda_handoff

    output_dir = tmp_path / "exports" / "1"
    source = tmp_path / "mesh.obj"
    source.write_text("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", encoding="utf-8")
    usda_path, sidecar_path = write_usda_handoff(
        output_dir, source, reconstruction_id=1, session_id=1, geo_transform={}
    )
    good_usda = usda_path.read_text(encoding="utf-8")
    good_sidecar = sidecar_path.read_text(encoding="utf-8")

    source.write_text("v 9 9 9\nv 8 0 0\nv 0 8 0\nf 1 2 3\n", encoding="utf-8")
    with patch("backend.services.usd_export.os.replace", side_effect=OSError("disk full")):
        with pytest.raises(OSError, match="disk full"):
            write_usda_handoff(
                output_dir, source, reconstruction_id=1, session_id=1, geo_transform={}
            )

    assert usda_path.read_text(encoding="utf-8") == good_usda
    assert sidecar_path.read_text(encoding="utf-8") == good_sidecar
    assert not list(output_dir.glob("*.tmp"))


def test_usd_handoff_rejects_obj_outside_exports(client, tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    monkeypatch.setattr(
        export_router, "get_config", lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})()
    )
    outside_mesh = tmp_path / "outside.obj"
    rec = _complete_mesh_reconstruction(client, exports_dir, obj_path=outside_mesh)

    response = client.get(f"/export/reconstructions/{rec.id}/usd")

    assert response.status_code == 422
    assert "outside exports directory" in response.json()["detail"]


def test_usd_handoff_requires_obj_geometry(client, tmp_path, monkeypatch):
    exports_dir = tmp_path / "exports"
    monkeypatch.setattr(
        export_router, "get_config", lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})()
    )
    rec = _complete_mesh_reconstruction(client, exports_dir)
    db = _db(client)
    db.query(Reconstruction).filter(Reconstruction.id == rec.id).update({"mesh_obj_path": None})
    db.commit()

    response = client.get(f"/export/reconstructions/{rec.id}/usd")

    assert response.status_code == 422
    assert response.json()["detail"] == "USD geometry export requires an existing OBJ mesh"


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")
def test_atomic_write_follows_the_umask(tmp_path):
    """mkstemp made 0600 exports, unreadable to the host user of a Docker bind mount."""
    from backend.services.usd_export import _atomic_write_text

    previous = os.umask(0o022)
    try:
        target = tmp_path / "mesh.usda"
        _atomic_write_text(target, "#usda 1.0\n")
    finally:
        os.umask(previous)

    assert stat.S_IMODE(target.stat().st_mode) == 0o644


def test_usd_handoff_write_failure_hides_the_path(client, tmp_path, monkeypatch, caplog):
    exports_dir = tmp_path / "exports"
    monkeypatch.setattr(
        export_router, "get_config", lambda: type("Cfg", (), {"exports_dir": str(exports_dir)})()
    )
    rec = _complete_mesh_reconstruction(client, exports_dir)
    failure = OSError(28, "No space left on device", "/srv/private/mesh.usda")

    with patch("backend.services.usd_export.write_usda_handoff", side_effect=failure):
        response = client.get(f"/export/reconstructions/{rec.id}/usd")

    assert response.status_code == 422
    assert "/srv/private" not in response.text and "error id" in response.json()["detail"]
    assert "/srv/private/mesh.usda" in caplog.text


@pytest.mark.parametrize(
    ("method", "route"), [("GET", "geopackage"), ("POST", "gis-project-files")]
)
def test_geopackage_driver_failure_hides_the_path(
    client, tmp_path, monkeypatch, caplog, method, route
):
    rec = _complete_mesh_reconstruction(client, tmp_path / "exports")

    def fail(*_args):
        raise RuntimeError("cannot open /srv/private/products.gpkg")

    monkeypatch.setattr(export_router, "_write_mapped_products_geopackage", fail)
    response = client.request(method, f"/export/reconstructions/{rec.id}/{route}")

    assert response.status_code == 422
    assert "/srv/private" not in response.text and "error id" in response.json()["detail"]
    assert "/srv/private/products.gpkg" in caplog.text
