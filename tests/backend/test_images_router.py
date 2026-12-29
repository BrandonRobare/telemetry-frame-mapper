from __future__ import annotations

import zipfile

import pytest


def _insert_session_and_image(client, flag="good"):
    from backend.db.models import Image
    from backend.db.models import Session as SM
    from backend.main import app

    db = app.state.test_db_session
    s = SM(name="img_s", folder_path="/tmp", photo_count=1, usable_count=1)
    db.add(s)
    db.commit()
    db.refresh(s)
    img = Image(
        session_id=s.id,
        filename="a.jpg",
        filepath="/tmp/a.jpg",
        flag=flag,
        usable=True,
    )
    db.add(img)
    db.commit()
    db.refresh(img)
    return s, img


def test_list_images_empty(client):
    resp = client.get("/images?session_id=999999")
    assert resp.status_code == 200
    assert resp.json() == []


def test_list_images_filter_flag(client):
    s, img = _insert_session_and_image(client, flag="blurry")
    resp = client.get(f"/images?session_id={s.id}&flag=blurry")
    assert resp.status_code == 200
    data = resp.json()
    assert len(data) >= 1
    assert all(i["flag"] == "blurry" for i in data)


def test_patch_image_flag(client):
    _, img = _insert_session_and_image(client)
    resp = client.patch(f"/images/{img.id}", json={"flag": "blurry"})
    assert resp.status_code == 200
    assert resp.json()["flag"] == "blurry"


def test_patch_image_not_found(client):
    resp = client.patch("/images/999999", json={"flag": "blurry"})
    assert resp.status_code == 404


def _add_second_image(client, session_id, flag="good"):
    from backend.db.models import Image
    from backend.main import app

    db = app.state.test_db_session
    img = Image(
        session_id=session_id,
        filename="b.jpg",
        filepath="/tmp/b.jpg",
        flag=flag,
        usable=True,
    )
    db.add(img)
    db.commit()
    db.refresh(img)
    return img


def test_bulk_patch_images_flag_and_usable(client):
    s, img1 = _insert_session_and_image(client)
    img2 = _add_second_image(client, s.id)
    resp = client.patch(
        "/images/bulk",
        json={"image_ids": [img1.id, img2.id], "flag": "blurry", "usable": False},
    )
    assert resp.status_code == 200
    assert resp.json()["updated"] == 2

    rows = client.get(f"/images?session_id={s.id}&flag=blurry").json()
    ids = {r["id"] for r in rows}
    assert {img1.id, img2.id} <= ids
    assert all(r["usable"] is False for r in rows if r["id"] in {img1.id, img2.id})


def test_bulk_patch_restores_null_marks_without_changing_omitted_fields(client):
    session, img = _insert_session_and_image(client)
    url = f"/images?session_id={session.id}"
    body = {"image_ids": [img.id]}
    assert client.patch("/images/bulk", json={**body, "flag": None}).json() == {"updated": 1}
    [row] = client.get(url).json()
    assert row["flag"] is None and row["usable"] is True
    assert client.patch("/images/bulk", json={**body, "usable": None}).json() == {"updated": 1}
    [row] = client.get(url).json()
    assert row["usable"] is None and row["flag"] is None
    assert client.get(f"/sessions/{session.id}").json()["usable_count"] == 0


def test_bulk_patch_images_empty_ids(client):
    resp = client.patch("/images/bulk", json={"image_ids": []})
    assert resp.status_code == 200
    assert resp.json()["updated"] == 0


def test_bulk_patch_images_requires_a_field(client):
    _, img = _insert_session_and_image(client)
    resp = client.patch("/images/bulk", json={"image_ids": [img.id]})
    assert resp.status_code == 400


def test_session_log_empty(client):
    resp = client.get("/session-log?session_id=999999")
    assert resp.status_code == 200
    assert resp.json() == []


def test_webodm_export(client):
    s, _ = _insert_session_and_image(client)
    resp = client.post(f"/export/webodm-georeferencing-csv?session_id={s.id}")
    assert resp.status_code == 200
    data = resp.json()
    assert "zip_path" in data
    assert data["image_count"] == 1
    assert data["export_type"] == "webodm_georeferencing_csv_only"
    with zipfile.ZipFile(data["zip_path"]) as zf:
        assert zf.namelist() == ["odm_georeferencing.csv"]


def test_webodm_georeferencing_csv_export_uses_configured_exports_dir(client, tmp_path):
    from unittest.mock import patch

    s, _ = _insert_session_and_image(client)
    session_id = s.id
    configured_exports_dir = tmp_path / "configured-exports"

    with patch("backend.routers.export.get_config") as mock_cfg:
        mock_cfg.return_value.exports_dir = str(configured_exports_dir)
        resp = client.post(f"/export/webodm-georeferencing-csv?session_id={session_id}")

    assert resp.status_code == 200
    data = resp.json()
    zip_path = data["zip_path"]
    assert zip_path == str(configured_exports_dir / f"webodm_georeferencing_csv_{s.id}.zip")
    assert configured_exports_dir.is_dir()
    with zipfile.ZipFile(zip_path) as zf:
        assert zf.namelist() == ["odm_georeferencing.csv"]


def test_webodm_georeferencing_csv_zip_downloads_after_build(client, tmp_path):
    """The Export tab downloads the zip the POST built, not only its server path (#952)."""
    import io
    from pathlib import Path
    from unittest.mock import patch

    s, _ = _insert_session_and_image(client)
    exports_dir = tmp_path / "exports"
    download_url = f"/export/webodm-georeferencing-csv/download?session_id={s.id}"

    with patch("backend.routers.export.get_config") as mock_cfg:
        mock_cfg.return_value.exports_dir = str(exports_dir)
        not_built = client.get(download_url)
        built = client.post(f"/export/webodm-georeferencing-csv?session_id={s.id}")
        resp = client.get(download_url)
        unknown = client.get("/export/webodm-georeferencing-csv/download?session_id=999999")

    assert not_built.status_code == 404
    assert "POST /export/webodm-georeferencing-csv" in not_built.json()["detail"]
    assert unknown.status_code == 404
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/zip"
    zip_name = f"webodm_georeferencing_csv_{s.id}.zip"
    assert f'filename="{zip_name}"' in resp.headers["content-disposition"]
    assert resp.content == Path(built.json()["zip_path"]).read_bytes()
    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        assert zf.namelist() == ["odm_georeferencing.csv"]
    # The response streamed a snapshot copy, which is gone once it was sent.
    assert [p.name for p in exports_dir.iterdir()] == [zip_name]


def test_image_list_includes_colmap_error_when_reconstruction_complete(client):
    from backend.db.models import Image, Reconstruction, ReconstructionFrame
    from backend.db.models import Session as SessionModel
    from backend.main import app

    db = app.state.test_db_session
    s = SessionModel(name="ReprojTest", folder_path="/tmp/rp", photo_count=1, usable_count=1)
    db.add(s)
    db.commit()
    db.refresh(s)

    img = Image(session_id=s.id, filename="frame_001.jpg", filepath="/f.jpg", usable=True)
    db.add(img)
    db.commit()
    db.refresh(img)

    rec = Reconstruction(session_id=s.id, preset="quick", status="complete", frames_used=1)
    db.add(rec)
    db.commit()
    db.refresh(rec)

    frame = ReconstructionFrame(reconstruction_id=rec.id, image_id=img.id, colmap_error_px=0.75)
    db.add(frame)
    db.commit()

    try:
        resp = client.get(f"/images?session_id={s.id}")
        assert resp.status_code == 200
        data = resp.json()
        assert len(data) >= 1
        target = next(d for d in data if d["filename"] == "frame_001.jpg")
        assert target["colmap_error_px"] == pytest.approx(0.75)
    finally:
        # Clean up to avoid polluting the shared session-scoped DB
        db.delete(frame)
        db.delete(rec)
        db.delete(img)
        db.delete(s)
        db.commit()


def test_image_list_colmap_error_null_when_no_reconstruction(client):
    from backend.db.models import Image
    from backend.db.models import Session as SessionModel
    from backend.main import app

    db = app.state.test_db_session
    s = SessionModel(name="NoRecTest", folder_path="/tmp/nr", photo_count=1, usable_count=1)
    db.add(s)
    db.commit()
    db.refresh(s)
    img = Image(session_id=s.id, filename="lone.jpg", filepath="/l.jpg", usable=True)
    db.add(img)
    db.commit()

    resp = client.get(f"/images?session_id={s.id}")
    assert resp.status_code == 200
    data = resp.json()
    target = next(d for d in data if d["filename"] == "lone.jpg")
    assert target["colmap_error_px"] is None


def test_get_thumb_redirects_relative_thumb_path_unchanged(client):
    _, img = _insert_session_and_image(client)

    from backend.db.models import Image
    from backend.main import app

    db = app.state.test_db_session
    db.query(Image).filter(Image.id == img.id).update({"thumb_path": "processed/1/thumbs/a.jpg"})
    db.commit()

    resp = client.get(f"/images/{img.id}/thumb", follow_redirects=False)

    assert resp.status_code == 307
    assert resp.headers["location"] == "/processed/1/thumbs/a.jpg"


def test_get_thumb_redirects_absolute_processed_path_under_processed(client, tmp_path, monkeypatch):
    _, img = _insert_session_and_image(client)
    processed_dir = tmp_path / "processed-root"
    thumb = processed_dir / "42" / "thumbs" / "frame.jpg"

    from backend.db.models import Image
    from backend.main import app

    monkeypatch.setattr(
        "backend.routers.images.get_config",
        lambda: type("Cfg", (), {"processed_dir": str(processed_dir)})(),
    )

    db = app.state.test_db_session
    db.query(Image).filter(Image.id == img.id).update({"thumb_path": str(thumb)})
    db.commit()

    resp = client.get(f"/images/{img.id}/thumb", follow_redirects=False)

    assert resp.status_code == 307
    assert resp.headers["location"] == "/processed/42/thumbs/frame.jpg"


def test_get_thumb_foreign_absolute_path_404s_when_basename_absent(
    client, tmp_path, monkeypatch
):
    """An absolute thumb outside processed never 500s, and a missing
    basename fallback is an explicit 404 rather than a silent static-mount
    miss (#876)."""
    _, img = _insert_session_and_image(client)
    processed_dir = tmp_path / "processed-root"
    processed_dir.mkdir(parents=True)

    from backend.db.models import Image
    from backend.main import app

    monkeypatch.setattr(
        "backend.routers.images.get_config",
        lambda: type("Cfg", (), {"processed_dir": str(processed_dir)})(),
    )

    db = app.state.test_db_session
    db.query(Image).filter(Image.id == img.id).update(
        {"thumb_path": str(tmp_path / "elsewhere" / "frame.jpg")}
    )
    db.commit()

    resp = client.get(f"/images/{img.id}/thumb", follow_redirects=False)

    assert resp.status_code == 404
    assert "Thumbnail file not found" in resp.json()["detail"]


def test_get_thumb_foreign_absolute_path_serves_existing_basename(
    client, tmp_path, monkeypatch
):
    """Foreign absolute thumbnails (macOS app-data layout) map by basename
    when that exact file exists under processed (#876)."""
    _, img = _insert_session_and_image(client)
    processed_dir = tmp_path / "processed-root"
    processed_dir.mkdir(parents=True)
    (processed_dir / "frame.jpg").write_bytes(b"thumb")

    from backend.db.models import Image
    from backend.main import app

    monkeypatch.setattr(
        "backend.routers.images.get_config",
        lambda: type("Cfg", (), {"processed_dir": str(processed_dir)})(),
    )

    db = app.state.test_db_session
    db.query(Image).filter(Image.id == img.id).update(
        {"thumb_path": str(tmp_path / "elsewhere" / "frame.jpg")}
    )
    db.commit()

    resp = client.get(f"/images/{img.id}/thumb", follow_redirects=False)

    assert resp.status_code == 307
    assert resp.headers["location"] == "/processed/frame.jpg"


def test_review_edits_keep_the_usable_count_current(client):
    from backend.db.models import Session as SM
    from backend.main import app

    session, first = _insert_session_and_image(client)
    second = _add_second_image(client, session.id)
    other, other_image = _insert_session_and_image(client)

    def usable(session_id):
        app.state.test_db_session.expire_all()
        return app.state.test_db_session.get(SM, session_id).usable_count

    client.patch(f"/images/{first.id}", json={"usable": False})
    assert usable(session.id) == 1  # the second image, which the stored count had missed
    client.patch("/images/bulk", json={"image_ids": [second.id, other_image.id], "usable": False})
    assert (usable(session.id), usable(other.id)) == (0, 0)
    client.patch(f"/images/{first.id}", json={"usable": True})
    assert usable(session.id) == 1


@pytest.mark.parametrize("bulk", [False, True])
def test_unknown_flag_is_rejected(client, bulk):
    _, img = _insert_session_and_image(client)
    path, extra = ("bulk", {"image_ids": [img.id]}) if bulk else (img.id, {})
    assert client.patch(f"/images/{path}", json={"flag": "blury", **extra}).status_code == 422
    for flag in ("good", "blurry", "dark", "bright", "no_gps", "unscored"):
        assert client.patch(f"/images/{path}", json={"flag": flag, **extra}).status_code == 200


@pytest.mark.parametrize(
    ("has_zone", "expected"),
    [
        (True, "2025-08-06T18:28:47Z"),
        (False, "2025-08-06T18:28:47"),  # local time, so it must not claim to be UTC
        (None, "2025-08-06T18:28:47Z"),  # imported before the zone was recorded: unchanged
    ],
)
def test_image_time_claims_utc_only_when_the_zone_is_known(client, has_zone, expected):
    from datetime import datetime

    from backend.main import app

    session, img = _insert_session_and_image(client)
    img.timestamp = datetime(2025, 8, 6, 18, 28, 47)
    img.timestamp_has_zone = has_zone
    app.state.test_db_session.commit()

    [listed] = client.get(f"/images?session_id={session.id}").json()
    assert (listed["timestamp"], listed["timestamp_has_zone"]) == (expected, has_zone)
    assert img.timestamp_iso == expected.replace("Z", "+00:00")
