"""GET /images/{image_id}/file returns the original photo, and nothing else."""

from __future__ import annotations

import pytest

JPEG = b"\xff\xd8\xff\xe0" + b"jpeg-body"
PNG = b"\x89PNG\r\n\x1a\n" + b"png-body"


def _image(filepath: str) -> int:
    from backend.db.models import Image
    from backend.db.models import Session as SM
    from backend.main import app

    db = app.state.test_db_session
    session = SM(name="originals", folder_path="", photo_count=1, usable_count=1)
    db.add(session)
    db.commit()
    image = Image(session_id=session.id, filename="photo.jpg", filepath=filepath)
    db.add(image)
    db.commit()
    return image.id


@pytest.mark.parametrize(
    ("name", "body", "media_type"),
    [("a.jpg", JPEG, "image/jpeg"), ("a.png", PNG, "image/png"), ("named.jpg", PNG, "image/png")],
)
def test_returns_the_original_typed_by_its_content(client, tmp_path, name, body, media_type):
    path = tmp_path / name
    path.write_bytes(body)

    response = client.get(f"/images/{_image(str(path))}/file")

    assert response.status_code == 200
    assert response.content == body
    assert response.headers["content-type"] == media_type
    assert response.headers["x-content-type-options"] == "nosniff"


def test_missing_row_is_404(client):
    assert client.get("/images/999999/file").status_code == 404


def test_missing_file_is_404(client, tmp_path):
    response = client.get(f"/images/{_image(str(tmp_path / 'gone.jpg'))}/file")

    assert response.status_code == 404


def test_a_directory_is_404(client, tmp_path):
    assert client.get(f"/images/{_image(str(tmp_path))}/file").status_code == 404


def test_a_file_that_is_not_a_jpeg_or_png_is_415(client, tmp_path):
    path = tmp_path / "secret.jpg"
    path.write_text("not a picture")

    response = client.get(f"/images/{_image(str(path))}/file")

    assert response.status_code == 415
    assert "not a picture" not in response.text
    assert str(tmp_path) not in response.text


def test_a_symlink_is_refused(client, tmp_path):
    target = tmp_path / "real.jpg"
    target.write_bytes(JPEG)
    link = tmp_path / "link.jpg"
    try:
        link.symlink_to(target)
    except OSError:
        pytest.skip("symlinks are not available")

    assert client.get(f"/images/{_image(str(link))}/file").status_code == 404


def test_a_relative_stored_path_is_refused(client, tmp_path, monkeypatch):
    (tmp_path / "a.jpg").write_bytes(JPEG)
    monkeypatch.chdir(tmp_path)

    assert client.get(f"/images/{_image('a.jpg')}/file").status_code == 404


def test_it_is_behind_the_pin_lock_and_outside_share_links(client, tmp_path, monkeypatch):
    from backend import main

    path = tmp_path / "a.jpg"
    path.write_bytes(JPEG)
    image_id = _image(str(path))
    monkeypatch.setitem(main.pin_lock_config, "enabled", True)

    assert client.get(f"/images/{image_id}/file").status_code == 401
    # With a built frontend, an unknown address answers 200 with the app's page.
    assert client.get(f"/share/images/{image_id}/file").content != JPEG
