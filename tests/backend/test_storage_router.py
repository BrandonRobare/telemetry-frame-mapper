from __future__ import annotations

import os
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from backend.main import app


@pytest.fixture
def client(setup_test_db):
    with TestClient(app) as c:
        yield c


def test_get_storage_summary_shape(client):
    resp = client.get("/storage/summary")
    assert resp.status_code == 200
    data = resp.json()
    assert "total_bytes" in data
    assert "by_type" in data
    assert "by_session" in data
    for key in ["imports", "processed", "exports", "data"]:
        assert key in data["by_type"]
        assert isinstance(data["by_type"][key], int)


def test_get_storage_summary_total_is_sum_of_parts(client):
    resp = client.get("/storage/summary")
    data = resp.json()
    parts_sum = sum(data["by_type"].values())
    assert data["total_bytes"] == parts_sum


def test_get_storage_summary_returns_list_for_by_session(client):
    resp = client.get("/storage/summary")
    assert isinstance(resp.json()["by_session"], list)


def test_backup_schedule_status_is_available_without_exposing_target_details(client):
    resp = client.get("/storage/backup-schedule")
    assert resp.status_code == 200
    assert resp.json()["enabled"] is False
    assert "local_destination" not in resp.text


def test_summary_reports_only_unreferenced_browser_uploads(client, tmp_path):
    from backend.db.models import Image
    from backend.db.models import Session as SessionModel
    from backend.services.storage_summary_cache import invalidate_storage_summary_cache

    uploads = tmp_path / "imports" / "browser_imports"

    def upload(name, manifest='{"session_id": 1}'):
        folder = uploads / name
        folder.mkdir(parents=True)
        (folder / "a.jpg").write_bytes(b"x" * 100)
        if manifest is not None:
            (folder / ".upload.json").write_text(manifest)
        return folder

    by_session = upload("a" * 32)
    orphan = upload("b" * 32)
    upload("not-an-upload-id")
    by_image = upload("c" * 32)
    upload("d" * 32, '{"session_id": null}')  # /complete has not committed yet
    upload("e" * 32, "{truncated")  # cannot tell, so leave it out
    (tmp_path / "mine").mkdir()
    (uploads / ("f" * 32)).symlink_to(tmp_path / "mine", target_is_directory=True)

    db = app.state.test_db_session
    session = SessionModel(name="s", folder_path=str(by_session))
    db.add(session)
    db.flush()
    db.add(Image(session_id=session.id, filename="a.jpg", filepath=str(by_image / "a.jpg")))
    db.commit()

    cfg = type(
        "Cfg",
        (),
        {
            f"{name}_dir": str(tmp_path / name)
            for name in ("exports", "imports", "processed", "data")
        },
    )()
    invalidate_storage_summary_cache()
    with patch("backend.routers.storage.get_config", return_value=cfg):
        data = client.get("/storage/summary").json()
    invalidate_storage_summary_cache()

    expected = sum(f.stat().st_size for f in orphan.iterdir())
    assert data["orphaned_uploads"] == {"count": 1, "bytes": expected}
    assert orphan.is_dir()  # reported, never deleted


def test_unreadable_file_keeps_the_other_sessions_and_is_reported(
    client, tmp_path, monkeypatch, caplog
):
    from backend.routers import storage

    processed = tmp_path / "processed"
    for name in ("1", "2"):
        (processed / name).mkdir(parents=True)
        (processed / name / "ok.jpg").write_bytes(b"x" * 10)
    (processed / "1" / "bad.jpg").write_bytes(b"x" * 10)
    dirs = {f"{name}_dir": str(tmp_path / name) for name in ("imports", "exports", "data")}
    monkeypatch.setattr(
        storage, "get_config", lambda: SimpleNamespace(processed_dir=str(processed), **dirs)
    )
    real_stat = os.stat

    def stat(path, *args, **kwargs):
        if str(path).endswith("bad.jpg"):
            raise PermissionError(13, "Permission denied", str(path))
        return real_stat(path, *args, **kwargs)

    monkeypatch.setattr(storage.os, "stat", stat)
    storage.invalidate_storage_summary_cache()
    try:
        response = client.get("/storage/summary")
    finally:
        storage.invalidate_storage_summary_cache()

    assert response.status_code == 200
    data = response.json()
    assert data["by_session"] == [
        {"session_id": "1", "bytes": 10}, {"session_id": "2", "bytes": 10}
    ]
    assert data["by_type"]["processed"] == 20
    assert data["errors"] == [{"location": "processed/1", "error": "Permission denied"}]
    assert str(tmp_path) not in response.text
    assert "bad.jpg" in caplog.text
