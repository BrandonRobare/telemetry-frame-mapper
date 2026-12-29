from __future__ import annotations

import os

import pytest
from fastapi.testclient import TestClient

from backend.main import app


@pytest.fixture
def client():
    return TestClient(app)


def test_list_files_returns_list(client, tmp_path, monkeypatch):
    (tmp_path / "test.jpg").write_bytes(b"fake image")

    import backend.routers.storage as storage_router
    mock_cfg = type("Cfg", (), {
        "imports_dir": str(tmp_path),
        "processed_dir": str(tmp_path),
        "exports_dir": str(tmp_path),
        "data_dir": str(tmp_path),
    })()
    monkeypatch.setattr(storage_router, "get_config", lambda: mock_cfg)

    resp = client.get("/storage/files?directory=imports")
    assert resp.status_code == 200
    data = resp.json()
    assert "files" in data
    assert any(f["name"] == "test.jpg" for f in data["files"])


def test_list_files_invalid_directory(client):
    resp = client.get("/storage/files?directory=nonexistent")
    assert resp.status_code == 422


def test_delete_file_not_found(client, tmp_path, monkeypatch):
    import backend.routers.storage as storage_router
    mock_cfg = type("Cfg", (), {
        "imports_dir": str(tmp_path),
        "processed_dir": str(tmp_path),
        "exports_dir": str(tmp_path),
        "data_dir": str(tmp_path),
    })()
    monkeypatch.setattr(storage_router, "get_config", lambda: mock_cfg)

    resp = client.delete("/storage/file?directory=imports&filename=does_not_exist.jpg")
    assert resp.status_code == 404


def test_delete_file_success(client, tmp_path, monkeypatch):
    import backend.routers.storage as storage_router
    mock_cfg = type("Cfg", (), {
        "imports_dir": str(tmp_path),
        "processed_dir": str(tmp_path),
        "exports_dir": str(tmp_path),
        "data_dir": str(tmp_path),
    })()
    monkeypatch.setattr(storage_router, "get_config", lambda: mock_cfg)

    f = tmp_path / "deleteme.txt"
    f.write_text("bye")

    resp = client.delete("/storage/file?directory=imports&filename=deleteme.txt")
    assert resp.status_code == 200
    assert resp.json()["deleted"] == str(f)
    assert not f.exists()


def test_delete_file_traversal_rejected(client):
    resp = client.delete("/storage/file?directory=imports&filename=../../../etc/passwd")
    assert resp.status_code == 400


def test_delete_file_invalid_directory(client):
    resp = client.delete("/storage/file?directory=secret&filename=foo.txt")
    assert resp.status_code == 422


@pytest.mark.parametrize("directory", ["data", "imports", "processed", "exports"])
def test_storage_protects_sqlite_files_even_in_shared_folders(
    client, tmp_path, monkeypatch, directory
):
    from sqlalchemy import create_engine

    from backend.core.config import AppConfig
    from backend.db import database

    folder = tmp_path / directory
    folder.mkdir()
    cfg = AppConfig(
        data_dir=str(tmp_path / "data"), imports_dir=str(folder),
        processed_dir=str(folder), exports_dir=str(folder),
    )
    monkeypatch.setattr("backend.routers.storage.get_config", lambda: cfg)
    if directory == "data":
        monkeypatch.setattr("backend.core.config.load_config", lambda: cfg)
        monkeypatch.setattr(database, "_runtime_root", lambda: tmp_path)
        url = database._default_database_url()
    else:
        monkeypatch.setenv("DATABASE_URL", f"sqlite:///{(folder / 'custom.sqlite').as_posix()}")
        url = os.environ["DATABASE_URL"]
    engine = create_engine(url)
    monkeypatch.setattr(database, "engine", engine)
    name = "drone_mapping.db" if directory == "data" else "custom.sqlite"
    protected = [folder / f"{name}{suffix}" for suffix in ("", "-journal", "-wal", "-shm")]
    for path in protected:
        path.write_bytes(b"protected")
    alias = folder / "innocent.txt"
    alias.hardlink_to(protected[0])
    (folder / "other.db").write_bytes(b"other")

    if directory == "data":
        assert client.get("/storage/files?directory=data").status_code == 422
        response = client.delete(f"/storage/file?directory=data&filename={name}")
        assert response.status_code == 422 and "database" in response.json()["detail"]
        directory = "imports"  # Another configured root points at data.

    listing = client.get(f"/storage/files?directory={directory}").json()
    assert [f["name"] for f in listing["files"]] == ["other.db"]
    for path in [*protected, alias]:
        response = client.delete(f"/storage/file?directory={directory}&filename={path.name}")
        assert response.status_code == 403 and "database" in response.json()["detail"]
        assert path.read_bytes() == b"protected"
    assert client.delete(f"/storage/file?directory={directory}&filename=other.db").is_success
