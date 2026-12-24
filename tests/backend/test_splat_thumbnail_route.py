"""GET /reconstruction/{id}/thumbnail returns the run's rendered still, and nothing else."""

from __future__ import annotations

import pytest

JPEG = b"\xff\xd8\xff\xe0" + b"jpeg-body"


def _run(thumb_path: str | None) -> int:
    from backend.db.models import Reconstruction
    from backend.db.models import Session as SM
    from backend.main import app

    db = app.state.test_db_session
    session = SM(name="stills", folder_path="", photo_count=1, usable_count=1)
    db.add(session)
    db.commit()
    run = Reconstruction(session_id=session.id, status="complete", thumb_path=thumb_path)
    db.add(run)
    db.commit()
    return run.id


def test_returns_the_still_named_by_the_row(client, tmp_path):
    path = tmp_path / "splat_1.jpg"
    path.write_bytes(JPEG)

    response = client.get(f"/reconstruction/{_run(str(path))}/thumbnail")

    assert response.status_code == 200
    assert response.content == JPEG
    assert response.headers["content-type"] == "image/jpeg"
    assert response.headers["x-content-type-options"] == "nosniff"


def test_a_missing_run_thumbnail_or_file_is_404(client, tmp_path):
    for run_id in (999999, _run(None), _run(str(tmp_path / "gone.jpg")), _run(str(tmp_path))):
        assert client.get(f"/reconstruction/{run_id}/thumbnail").status_code == 404


def test_a_symlink_and_a_relative_path_are_refused(client, tmp_path, monkeypatch):
    target = tmp_path / "real.jpg"
    target.write_bytes(JPEG)
    monkeypatch.chdir(tmp_path)
    assert client.get(f"/reconstruction/{_run('real.jpg')}/thumbnail").status_code == 404
    link = tmp_path / "link.jpg"
    try:
        link.symlink_to(target)
    except OSError:
        pytest.skip("symlinks are not available")
    assert client.get(f"/reconstruction/{_run(str(link))}/thumbnail").status_code == 404


def test_a_file_that_is_not_a_picture_is_415(client, tmp_path):
    path = tmp_path / "secret.jpg"
    path.write_text("not a picture")

    response = client.get(f"/reconstruction/{_run(str(path))}/thumbnail")

    assert response.status_code == 415
    assert "not a picture" not in response.text
    assert str(tmp_path) not in response.text


def test_it_is_behind_the_pin_lock(client, tmp_path, monkeypatch):
    from backend import main

    path = tmp_path / "a.jpg"
    path.write_bytes(JPEG)
    run_id = _run(str(path))
    monkeypatch.setitem(main.pin_lock_config, "enabled", True)

    assert client.get(f"/reconstruction/{run_id}/thumbnail").status_code == 401


@pytest.fixture
def processed(tmp_path, monkeypatch):
    from backend.core.config import get_config

    folder = tmp_path / "processed"
    (folder / "thumbs").mkdir(parents=True)
    (folder / "thumbs" / "splat_1.jpg").write_bytes(JPEG)
    monkeypatch.setattr(get_config(), "processed_dir", str(folder))
    return folder


def test_a_still_stored_relative_by_an_older_version_is_served(client, processed):
    response = client.get(f"/reconstruction/{_run('processed/thumbs/splat_1.jpg')}/thumbnail")

    assert response.status_code == 200
    assert response.content == JPEG


def test_a_relative_path_never_leaves_the_processed_folder(client, processed, tmp_path):
    (tmp_path / "outside.jpg").write_bytes(JPEG)
    for stored in (
        "processed/../outside.jpg",
        "processed/thumbs/../../outside.jpg",
        "../outside.jpg",
        "outside.jpg",
        "processed",
    ):
        assert client.get(f"/reconstruction/{_run(stored)}/thumbnail").status_code == 404


def test_a_relative_symlink_is_refused(client, processed, tmp_path):
    (tmp_path / "outside.jpg").write_bytes(JPEG)
    try:
        (processed / "thumbs" / "out.jpg").symlink_to(tmp_path / "outside.jpg")
        (processed / "thumbs" / "in.jpg").symlink_to(processed / "thumbs" / "splat_1.jpg")
        (processed / "away").symlink_to(tmp_path, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks are not available")
    links = ("thumbs/out.jpg", "thumbs/in.jpg", "away/outside.jpg")
    for stored in (f"processed/{link}" for link in links):
        assert client.get(f"/reconstruction/{_run(stored)}/thumbnail").status_code == 404
