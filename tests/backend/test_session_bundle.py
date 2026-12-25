from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from backend.db.models import (
    Annotation,
    Defect,
    DefectImage,
    FlightEntry,
    FlightLog,
    FlightLogPoint,
    Footprint,
    Image,
    Measurement,
    Reconstruction,
    SessionFrameSelection,
    SessionLogEntry,
)
from backend.db.models import Session as SessionModel


def _db(client):
    from backend.main import app
    return app.state.test_db_session


def _cfg(tmp_path):
    return type(
        "Cfg",
        (),
        {
            "exports_dir": str(tmp_path / "exports"),
            "imports_dir": str(tmp_path / "imports"),
            "processed_dir": str(tmp_path / "processed"),
            "data_dir": str(tmp_path / "data"),
        },
    )()


def _archive(client, cfg, session_id):
    with (
        patch("backend.routers.sessions.get_config", return_value=cfg),
        patch("backend.services.session_bundle.get_config", return_value=cfg),
    ):
        return client.post(f"/sessions/{session_id}/archive")


def _restore(client, cfg, zip_path):
    with (
        patch("backend.routers.sessions.get_config", return_value=cfg),
        patch("backend.services.session_bundle.get_config", return_value=cfg),
    ):
        return client.post("/sessions/restore", json={"zip_path": zip_path})


def test_archive_session_not_found(client, tmp_path):
    resp = _archive(client, _cfg(tmp_path), 999999)
    assert resp.status_code == 404


def test_restore_missing_zip_not_found(client, tmp_path):
    # missing file, but under an allowed root (exports_dir) → 404, not the 400 confinement error
    resp = _restore(client, _cfg(tmp_path), str(tmp_path / "exports" / "missing.zip"))
    assert resp.status_code == 404


def test_restore_rejects_zip_path_outside_allowed_dirs(client, tmp_path):
    # a path outside imports/exports/data must not be readable via restore (path injection)
    resp = _restore(client, _cfg(tmp_path), str(tmp_path / "evil.zip"))
    assert resp.status_code == 400


def test_restore_rejects_sibling_of_allowed_directory(client, tmp_path):
    resp = _restore(client, _cfg(tmp_path), str(tmp_path / "exports2" / "bundle.zip"))
    assert resp.status_code == 400


@pytest.mark.parametrize("candidate_kind", ["outside", "traversal", "sibling"])
def test_restore_rejects_untrusted_candidates_before_archive_open(client, tmp_path, candidate_kind):
    cfg = _cfg(tmp_path)
    imports = Path(cfg.imports_dir)
    candidates = {
        "outside": tmp_path.parent / "untrusted" / "bundle.zip",
        "traversal": imports / ".." / "untrusted" / "bundle.zip",
        "sibling": tmp_path / "imports2" / "bundle.zip",
    }
    archive_file_check = patch(
        "pathlib.Path.is_file", side_effect=AssertionError("archive opened before rejection")
    )

    with (
        patch("backend.services.session_bundle.restore_session_archive") as restore,
        archive_file_check,
    ):
        resp = _restore(client, cfg, str(candidates[candidate_kind]))

    assert resp.status_code == 400
    restore.assert_not_called()


def test_restore_rejects_symlinked_archive_before_archive_open(client, tmp_path):
    cfg = _cfg(tmp_path)
    target = tmp_path / "untrusted" / "bundle.zip"
    target.parent.mkdir()
    target.write_bytes(b"zip")
    archive = Path(cfg.imports_dir) / "bundle.zip"
    archive.parent.mkdir()
    try:
        archive.symlink_to(target)
    except OSError:
        pytest.skip("symlinks are unavailable")
    archive_file_check = patch(
        "pathlib.Path.is_file", side_effect=AssertionError("archive opened before rejection")
    )

    with (
        patch("backend.services.session_bundle.restore_session_archive") as restore,
        archive_file_check,
    ):
        resp = _restore(client, cfg, str(archive))

    assert resp.status_code == 400
    restore.assert_not_called()


def test_restore_symlink_resolution_failure_is_generic(client, tmp_path):
    cfg = _cfg(tmp_path)
    archive = Path(cfg.imports_dir) / "bundle.zip"
    archive.parent.mkdir()
    try:
        archive.symlink_to(archive)
    except OSError:
        pytest.skip("symlinks are unavailable")

    safe_client = TestClient(client.app, raise_server_exceptions=False)
    resp = _restore(safe_client, cfg, str(archive))

    assert resp.status_code in {400, 404}
    assert resp.json()["detail"] in {
        "Archive path is outside allowed directories",
        "Archive zip not found",
    }


def test_restore_finds_nested_archive_from_allowed_root(client, tmp_path):
    cfg = _cfg(tmp_path)
    db = _db(client)
    session = SessionModel(name="Nested archive", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.refresh(session)

    archive_resp = _archive(client, cfg, session.id)
    assert archive_resp.status_code == 200
    archive = Path(archive_resp.json()["bundle_path"])
    nested = Path(cfg.imports_dir) / "incoming" / archive.name
    nested.parent.mkdir(parents=True)
    archive.replace(nested)

    resp = _restore(client, cfg, str(nested))

    assert resp.status_code == 200
    restored = db.get(SessionModel, resp.json()["session_id"])
    assert restored is not None
    assert restored.id != session.id


@pytest.mark.parametrize("root_spelling", ["symlink", "parent_component"])
def test_archive_restore_accepts_configured_root_spelling(client, tmp_path, root_spelling):
    cfg = _cfg(tmp_path)
    real = tmp_path / "actual-exports"
    real.mkdir()
    if root_spelling == "symlink":
        configured = tmp_path / "exports-link"
        configured.symlink_to(real, target_is_directory=True)
    else:
        intermediate = tmp_path / "intermediate"
        intermediate.mkdir()
        configured = intermediate / ".." / "actual-exports"
    cfg.exports_dir = str(configured)  # type: ignore[attr-defined]
    db = _db(client)
    session = SessionModel(name="Configured root", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.refresh(session)

    archived = _archive(client, cfg, session.id)
    assert archived.status_code == 200
    bundle_path = Path(archived.json()["bundle_path"])
    assert bundle_path == real / f"session_{session.id}_archive.zip"
    restored = _restore(client, cfg, str(bundle_path))
    assert restored.status_code == 200
    assert db.get(SessionModel, restored.json()["session_id"]).name == session.name


def test_restore_does_not_enumerate_data_root(client, tmp_path, monkeypatch):
    # restore must resolve the archive directly from the (already-confined) path, never by
    # walking the data root — that walk would be a DoS on real roots (10^5+ files). #500
    cfg = _cfg(tmp_path)
    archive = tmp_path / "exports" / "bundle.zip"
    archive.parent.mkdir(parents=True)
    archive.write_bytes(b"zip")

    def _boom(self, *a, **k):
        raise AssertionError("restore must not rglob the data root")

    monkeypatch.setattr("pathlib.Path.rglob", _boom)
    with patch(
        "backend.services.session_bundle.restore_session_archive",
        return_value={"session_id": 9},
    ):
        resp = _restore(client, cfg, str(archive))
    assert resp.status_code == 200


def test_session_archive_rejects_sibling_of_exports(tmp_path):
    from backend.services.session_bundle import build_session_archive

    with (
        patch("backend.services.session_bundle.get_config", return_value=_cfg(tmp_path)),
        pytest.raises(ValueError, match="outside exports directory"),
    ):
        build_session_archive(tmp_path / "exports2" / "bundle.zip", None, None)


@pytest.mark.parametrize("kind", ["traversal", "symlink_parent", "symlink_target"])
def test_session_archive_rejects_aliased_output_before_db_access(tmp_path, kind):
    from backend.services.session_bundle import build_session_archive

    exports = tmp_path / "exports"
    exports.mkdir()
    (exports / "real").mkdir()
    if kind == "traversal":
        archive = exports / "real" / ".." / "bundle.zip"
    elif kind == "symlink_parent":
        (exports / "alias").symlink_to(exports / "real", target_is_directory=True)
        archive = exports / "alias" / "bundle.zip"
    else:
        archive = exports / "bundle.zip"
        archive.symlink_to(exports / "real" / "bundle.zip")

    with patch("backend.services.session_bundle.get_config", return_value=_cfg(tmp_path)):
        with pytest.raises(ValueError, match="outside exports directory"):
            build_session_archive(archive, None, None)
    assert not (exports / "real" / "bundle.zip").exists()


@pytest.mark.parametrize("kind", ["traversal", "symlink_parent", "symlink_file"])
def test_restore_rejects_aliases_even_when_target_is_inside_allowed_root(client, tmp_path, kind):
    cfg = _cfg(tmp_path)
    imports = Path(cfg.imports_dir)
    (imports / "real").mkdir(parents=True)
    (imports / "real" / "bundle.zip").write_bytes(b"not an archive")
    if kind == "traversal":
        candidate = imports / "real" / ".." / "real" / "bundle.zip"
    elif kind == "symlink_parent":
        (imports / "alias").symlink_to(imports / "real", target_is_directory=True)
        candidate = imports / "alias" / "bundle.zip"
    else:
        candidate = imports / "bundle.zip"
        candidate.symlink_to(imports / "real" / "bundle.zip")
    with patch("backend.services.session_bundle.restore_session_archive") as restore:
        resp = _restore(client, cfg, str(candidate))
    assert resp.status_code == 400
    restore.assert_not_called()


def test_restore_artifact_rejects_zip_slip(tmp_path):
    # a crafted archive_path that escapes restore_root must be rejected (zip-slip)
    from backend.services.session_bundle import _restore_artifact

    zip_file = tmp_path / "bundle.zip"
    with zipfile.ZipFile(zip_file, "w") as zf:
        zf.writestr("manifest.json", "{}")
    restore_root = tmp_path / "restored" / "1"
    manifest = {
        "artifacts": [
            {
                "table": "images",
                "row_id": 1,
                "field": "filepath",
                "archive_path": "artifacts/../../../escape.bin",
            }
        ]
    }
    with zipfile.ZipFile(zip_file) as zf:
        try:
            _restore_artifact(zf, manifest, "images", 1, "filepath", restore_root)
            raised = False
        except ValueError:
            raised = True
    assert raised, "zip-slip archive_path was not rejected"
    assert not (tmp_path / "escape.bin").exists()


def test_archive_creates_zip_with_manifest_and_bundled_artifact(client, tmp_path):
    cfg = _cfg(tmp_path)
    db = _db(client)
    session = SessionModel(name="Field Session", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.refresh(session)

    thumb = tmp_path / "frame1_thumb.jpg"
    thumb.write_bytes(b"thumb")
    db.add(
        Image(
            session_id=session.id,
            filename="frame1.jpg",
            filepath=str(tmp_path / "frame1.jpg"),
            thumb_path=str(thumb),
        )
    )
    db.commit()

    resp = _archive(client, cfg, session.id)
    assert resp.status_code == 200
    body = resp.json()
    assert body["format_version"] == 1
    assert body["session"]["name"] == "Field Session"
    assert len(body["images"]) == 1

    with zipfile.ZipFile(body["bundle_path"]) as zf:
        names = set(zf.namelist())
    assert "manifest.json" in names
    assert any(n.startswith("artifacts/images/") and n.endswith("frame1_thumb.jpg") for n in names)


def test_round_trip_remaps_reconstruction_lineage_and_measurements(client, tmp_path):
    cfg = _cfg(tmp_path)
    db = _db(client)

    session = SessionModel(
        name="Roof Survey", folder_path=str(tmp_path), photo_count=2, usable_count=2
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    original_session_id = session.id

    img1 = Image(session_id=session.id, filename="a.jpg", filepath=str(tmp_path / "a.jpg"))
    img2 = Image(session_id=session.id, filename="b.jpg", filepath=str(tmp_path / "b.jpg"))
    db.add_all([img1, img2])
    db.commit()

    # A reconstruction belonging to a *different* session — used below as a
    # parent reference that lives outside the archived bundle.
    other_session = SessionModel(name="Other", folder_path=str(tmp_path))
    db.add(other_session)
    db.commit()
    db.refresh(other_session)
    outside_rec = Reconstruction(session_id=other_session.id, status="complete")
    db.add(outside_rec)
    db.commit()
    db.refresh(outside_rec)

    splat = tmp_path / "splat.ply"
    splat.write_bytes(b"splat")
    parent_rec = Reconstruction(
        session_id=session.id, status="complete", frames_used=2, splat_path=str(splat)
    )
    db.add(parent_rec)
    db.commit()
    db.refresh(parent_rec)

    child_rec = Reconstruction(
        session_id=session.id,
        status="complete",
        parent_reconstruction_id=parent_rec.id,
        frames_used=2,
    )
    db.add(child_rec)
    db.commit()
    db.refresh(child_rec)

    # Lineage pointing at a reconstruction outside the bundle — must be
    # dropped (not remapped) on restore.
    dangling_rec = Reconstruction(
        session_id=session.id, status="complete", parent_reconstruction_id=outside_rec.id
    )
    db.add(dangling_rec)
    db.commit()
    db.refresh(dangling_rec)

    db.add(
        Measurement(
            reconstruction_id=parent_rec.id,
            kind="distance",
            points_json="[]",
            value=1.5,
            unit="m",
        )
    )
    db.add(
        Annotation(reconstruction_id=parent_rec.id, label="crack", lat=1.0, lon=2.0, alt_m=3.0)
    )
    db.commit()

    archive_resp = _archive(client, cfg, session.id)
    assert archive_resp.status_code == 200
    zip_path = archive_resp.json()["bundle_path"]

    restore_resp = _restore(client, cfg, zip_path)
    assert restore_resp.status_code == 200
    result = restore_resp.json()

    new_session_id = result["session_id"]
    assert new_session_id != original_session_id
    # original session untouched (restore must never clobber it)
    assert db.query(SessionModel).filter(SessionModel.id == original_session_id).first() is not None

    new_images = db.query(Image).filter(Image.session_id == new_session_id).all()
    assert len(new_images) == 2
    assert {i.id for i in new_images}.isdisjoint({img1.id, img2.id})

    new_recs = (
        db.query(Reconstruction)
        .filter(Reconstruction.session_id == new_session_id)
        .order_by(Reconstruction.id)
        .all()
    )
    assert len(new_recs) == 3  # parent, child, dangling — outside_rec's session excluded
    new_ids = {r.id for r in new_recs}
    assert new_ids.isdisjoint({parent_rec.id, child_rec.id, dangling_rec.id, outside_rec.id})

    new_parent = next(r for r in new_recs if r.parent_reconstruction_id is None and r.splat_path)
    new_child = next(r for r in new_recs if r.parent_reconstruction_id == new_parent.id)
    new_dangling = next(r for r in new_recs if r.id not in (new_parent.id, new_child.id))
    assert new_dangling.parent_reconstruction_id is None  # dropped: pointed outside the bundle

    new_measurements = (
        db.query(Measurement).filter(Measurement.reconstruction_id == new_parent.id).all()
    )
    assert len(new_measurements) == 1
    assert new_measurements[0].value == 1.5

    new_annotations = (
        db.query(Annotation).filter(Annotation.reconstruction_id == new_parent.id).all()
    )
    assert len(new_annotations) == 1
    assert new_annotations[0].label == "crack"

    # bundled splat artifact was copied back into place and the path rewritten
    assert new_parent.splat_path != str(splat)
    from pathlib import Path
    assert Path(new_parent.splat_path).is_file()


def test_round_trip_child_tables_footprints_flightlogs_defects(client, tmp_path):
    cfg = _cfg(tmp_path)
    db = _db(client)

    session = SessionModel(name="Full Session", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.refresh(session)

    img = Image(session_id=session.id, filename="a.jpg", filepath=str(tmp_path / "a.jpg"))
    db.add(img)
    db.commit()
    db.refresh(img)

    db.add(Footprint(image_id=img.id, geom_wkt="POINT(0 0)", ground_width_m=10.0))

    flight_log = FlightLog(session_id=session.id, filename="log.bin", format="dji")
    db.add(flight_log)
    db.commit()
    db.refresh(flight_log)
    db.add(FlightLogPoint(flight_log_id=flight_log.id, latitude=1.0, longitude=2.0))

    db.add(FlightEntry(session_id=session.id, battery_id="B1", start_pct=100, end_pct=20))
    db.add(SessionLogEntry(session_id=session.id, event_type="import", message="hi"))
    db.add(SessionFrameSelection(session_id=session.id, image_id=img.id))

    defect = Defect(session_id=session.id, category="crack", severity="high")
    db.add(defect)
    db.commit()
    db.refresh(defect)
    db.add(DefectImage(defect_id=defect.id, image_id=img.id))
    db.commit()

    archive_resp = _archive(client, cfg, session.id)
    assert archive_resp.status_code == 200
    zip_path = archive_resp.json()["bundle_path"]

    restore_resp = _restore(client, cfg, zip_path)
    assert restore_resp.status_code == 200
    new_session_id = restore_resp.json()["session_id"]

    new_img = db.query(Image).filter(Image.session_id == new_session_id).first()
    assert new_img is not None

    new_footprint = db.query(Footprint).filter(Footprint.image_id == new_img.id).first()
    assert new_footprint is not None
    assert new_footprint.ground_width_m == 10.0

    new_flight_log = db.query(FlightLog).filter(FlightLog.session_id == new_session_id).first()
    assert new_flight_log is not None
    new_points = (
        db.query(FlightLogPoint).filter(FlightLogPoint.flight_log_id == new_flight_log.id).all()
    )
    assert len(new_points) == 1
    assert new_points[0].latitude == 1.0

    assert (
        db.query(FlightEntry).filter(FlightEntry.session_id == new_session_id).count() == 1
    )
    assert (
        db.query(SessionLogEntry).filter(SessionLogEntry.session_id == new_session_id).count()
        == 1
    )
    assert (
        db.query(SessionFrameSelection)
        .filter(
            SessionFrameSelection.session_id == new_session_id,
            SessionFrameSelection.image_id == new_img.id,
        )
        .count()
        == 1
    )

    new_defect = db.query(Defect).filter(Defect.session_id == new_session_id).first()
    assert new_defect is not None
    assert (
        db.query(DefectImage)
        .filter(DefectImage.defect_id == new_defect.id, DefectImage.image_id == new_img.id)
        .count()
        == 1
    )


def test_restore_drops_project_id_not_included_in_bundle(client, tmp_path):
    cfg = _cfg(tmp_path)
    db = _db(client)
    from backend.db.models import Project

    project = Project(name="P")
    db.add(project)
    db.commit()
    db.refresh(project)

    session = SessionModel(name="Projected", folder_path=str(tmp_path), project_id=project.id)
    db.add(session)
    db.commit()
    db.refresh(session)

    archive_resp = _archive(client, cfg, session.id)
    zip_path = archive_resp.json()["bundle_path"]
    restore_resp = _restore(client, cfg, zip_path)
    new_session_id = restore_resp.json()["session_id"]

    new_session = db.query(SessionModel).filter(SessionModel.id == new_session_id).first()
    assert new_session.project_id is None


# ---------------------------------------------------------------------------
# Crafted-manifest hardening. manifest.json is attacker-controlled input: the
# archive path is confined to a data root, but POST /uploads/imports/{id}/chunk
# lets anyone write arbitrary bytes into imports/, so archive *contents* are not
# trusted just because the archive's location is.
# ---------------------------------------------------------------------------

_EMPTY_MANIFEST_TABLES = (
    "images",
    "footprints",
    "flight_logs",
    "flight_log_points",
    "flight_entries",
    "log_entries",
    "reconstructions",
    "reconstruction_frames",
    "annotations",
    "measurements",
    "frame_selections",
    "defects",
    "defect_images",
    "artifacts",
)


def _crafted_bundle(tmp_path, **tables):
    """Write a bundle whose manifest.json is hand-authored rather than exported."""
    import json

    manifest = {t: [] for t in _EMPTY_MANIFEST_TABLES}
    manifest["export_type"] = "session_archive_bundle"
    manifest["session"] = {"name": "crafted", "folder_path": "/srv/somewhere-else"}
    manifest.update(tables)

    zip_path = tmp_path / "imports" / "crafted.jpg"
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr("manifest.json", json.dumps(manifest))
    return zip_path


def test_restore_drops_path_columns_not_backed_by_a_bundled_artifact(client, tmp_path):
    # A manifest can name any file on the server. Every path column must come back
    # NULL unless this restore actually wrote the file, otherwise a later
    # GET /reconstruction/{id}/splat serves whatever the manifest pointed at.
    cfg = _cfg(tmp_path)
    db = _db(client)
    secret = tmp_path / "id_rsa"
    secret.write_text("PRIVATE KEY")

    zip_path = _crafted_bundle(
        tmp_path,
        reconstructions=[
            {
                "id": 1,
                "status": "complete",
                "splat_path": str(secret),
                "coverage_gaps_path": str(secret),
                "colmap_dir": str(tmp_path),
                "pointcloud_path": str(secret),
            }
        ],
    )

    resp = _restore(client, cfg, str(zip_path))
    assert resp.status_code == 200

    rec = (
        db.query(Reconstruction)
        .filter(Reconstruction.session_id == resp.json()["session_id"])
        .one()
    )
    assert rec.splat_path is None
    assert rec.coverage_gaps_path is None
    assert rec.colmap_dir is None
    assert rec.pointcloud_path is None


def test_restore_strips_traversal_from_image_filename(client, tmp_path):
    # filename is later joined onto the COLMAP workspace dir by _prepare_images, so a
    # value like "../../../config.yaml" would escape it on the copy2 fallback.
    cfg = _cfg(tmp_path)
    db = _db(client)

    zip_path = _crafted_bundle(
        tmp_path,
        images=[{"id": 1, "filename": r"../../../../config.yaml", "usable": True}],
    )

    resp = _restore(client, cfg, str(zip_path))
    assert resp.status_code == 200

    img = db.query(Image).filter(Image.session_id == resp.json()["session_id"]).one()
    assert img.filename == "config.yaml"
    assert ".." not in img.filepath


def test_restore_strips_windows_traversal_from_image_filename(client, tmp_path):
    # Backslash separators and drive letters must be stripped on any host OS — a
    # POSIX server may restore a bundle authored on Windows.
    cfg = _cfg(tmp_path)
    db = _db(client)

    zip_path = _crafted_bundle(
        tmp_path,
        images=[{"id": 1, "filename": r"C:\Windows\System32\evil.jpg", "usable": True}],
    )

    resp = _restore(client, cfg, str(zip_path))
    assert resp.status_code == 200

    img = db.query(Image).filter(Image.session_id == resp.json()["session_id"]).one()
    assert img.filename == "evil.jpg"


def test_restore_session_folder_path_is_not_taken_from_the_manifest(client, tmp_path):
    cfg = _cfg(tmp_path)
    db = _db(client)
    zip_path = _crafted_bundle(tmp_path)

    resp = _restore(client, cfg, str(zip_path))
    assert resp.status_code == 200

    session = (
        db.query(SessionModel)
        .filter(SessionModel.id == resp.json()["session_id"])
        .one()
    )
    assert session.folder_path != "/srv/somewhere-else"
    assert "restored_sessions" in session.folder_path


def test_restore_rejects_unknown_column_without_committing_partial_rows(client, tmp_path):
    # Model(**data) raises TypeError for a manifest key that isn't a column. That used
    # to escape as a 500 *after* earlier tables had already committed, stranding a
    # half-restored session and growing the DB on every retry.
    cfg = _cfg(tmp_path)
    db = _db(client)
    before = db.query(SessionModel).count()

    zip_path = _crafted_bundle(
        tmp_path,
        images=[{"id": 1, "filename": "a.jpg", "usable": True}],
        reconstructions=[{"id": 1, "status": "complete", "not_a_real_column": 1}],
    )

    resp = _restore(client, cfg, str(zip_path))
    assert resp.status_code == 422

    db.rollback()
    assert db.query(SessionModel).count() == before
    assert db.query(SessionModel).filter(SessionModel.name == "crafted").count() == 0


def test_restore_rejects_zip_entries_over_configured_budgets(client, tmp_path, monkeypatch):
    from backend.services import session_bundle

    cfg = _cfg(tmp_path)
    cases = (
        ("MAX_ZIP_ENTRY_COUNT", 1, {"ignored": b"x"}),
        ("MAX_ZIP_ENTRY_SIZE", 512, {"ignored": b"x" * 513}),
        ("MAX_ZIP_TOTAL_SIZE", 512, {"first": b"x" * 300, "second": b"x" * 300}),
        ("MAX_ZIP_COMPRESSION_RATIO", 2, {"ignored": b"x" * 2_000}),
    )
    defaults = {
        "MAX_ZIP_ENTRY_COUNT": 100,
        "MAX_ZIP_ENTRY_SIZE": 10_000,
        "MAX_ZIP_TOTAL_SIZE": 10_000,
        "MAX_ZIP_COMPRESSION_RATIO": 1_000,
    }
    for limit, value, entries in cases:
        with monkeypatch.context() as scoped:
            for name, default in defaults.items():
                scoped.setattr(session_bundle, name, value if name == limit else default)
            zip_path = _crafted_bundle(tmp_path)
            with zipfile.ZipFile(zip_path, "a", compression=zipfile.ZIP_DEFLATED) as zf:
                for name, data in entries.items():
                    zf.writestr(name, data)

            response = _restore(client, cfg, str(zip_path))

            assert response.status_code == 422


def test_restore_cleans_staging_after_truncated_artifact(client, tmp_path, monkeypatch):
    cfg = _cfg(tmp_path)
    zip_path = _crafted_bundle(
        tmp_path,
        images=[{"id": 1, "filename": "a.jpg", "usable": True}],
        artifacts=[
            {
                "table": "images",
                "row_id": 1,
                "field": "filepath",
                "archive_path": "artifacts/images/1/filepath/a.jpg",
            }
        ],
    )
    artifact_path = "artifacts/images/1/filepath/a.jpg"
    with zipfile.ZipFile(zip_path, "a") as zf:
        zf.writestr(artifact_path, b"expected artifact bytes")

    real_open = zipfile.ZipFile.open

    def truncated_open(self, name, *args, **kwargs):
        if getattr(name, "filename", name) == artifact_path:
            return io.BytesIO(b"truncated")
        return real_open(self, name, *args, **kwargs)

    monkeypatch.setattr(zipfile.ZipFile, "open", truncated_open)
    response = _restore(client, cfg, str(zip_path))

    assert response.status_code == 422
    assert _db(client).query(SessionModel).filter(SessionModel.name == "crafted").count() == 0
    restored_root = Path(cfg.imports_dir) / "restored_sessions"
    assert not list(restored_root.iterdir())


def test_failed_archive_keeps_the_previous_one_and_leaves_no_temp_file(client, tmp_path):
    from backend.db.models import Session as SessionModel
    from backend.services import session_bundle

    db = _db(client)
    session = SessionModel(name="s", folder_path="/tmp/s", photo_count=0, usable_count=0)
    db.add(session)
    db.commit()
    archive = tmp_path / "exports" / "bundle.zip"
    archive.parent.mkdir()
    archive.write_bytes(b"previous")
    with (
        patch.object(session_bundle, "get_config", return_value=_cfg(tmp_path)),
        patch.object(session_bundle, "_bundle_artifacts", side_effect=OSError("disk full")),
        pytest.raises(OSError, match="disk full"),
    ):
        session_bundle.build_session_archive(archive, session, db)
    assert archive.read_bytes() == b"previous"
    assert [path.name for path in archive.parent.iterdir()] == ["bundle.zip"]


def test_restore_fails_rows_that_were_live_when_archived(client, tmp_path):
    """#1007: two live rows would hit the one-live-run index, and neither has a job."""
    cfg = _cfg(tmp_path)
    db = _db(client)
    zip_path = _crafted_bundle(
        tmp_path,
        reconstructions=[
            {"id": 1, "status": "running_colmap"},
            {"id": 2, "status": "pending"},
            {"id": 3, "status": "complete"},
        ],
    )

    resp = _restore(client, cfg, str(zip_path))

    assert resp.status_code == 200
    rows = (
        db.query(Reconstruction)
        .filter(Reconstruction.session_id == resp.json()["session_id"])
        .order_by(Reconstruction.id)
        .all()
    )
    assert [r.status for r in rows] == ["failed", "failed", "complete"]
    assert rows[0].error_msg


@pytest.mark.parametrize("live", ["pending", "running"])
def test_restore_fails_live_outputs_so_they_can_be_started_again(client, tmp_path, live):
    """No job comes with the archive, so a live output status would never finish."""
    from backend.services import orthomosaic_export
    from backend.services.errors import AlreadyRunningError
    from backend.services.reconstruction import flythrough, mesh, semantic

    cfg = _cfg(tmp_path)
    db = _db(client)
    session = SessionModel(name="s", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    splat = tmp_path / "splat.ply"
    splat.write_bytes(b"splat")
    outputs = ("mesh", "flythrough", "semantic", "ortho")
    db.add(
        Reconstruction(
            session_id=session.id,
            status="complete",
            splat_path=str(splat),
            **{f"{name}_status": live for name in outputs},
        )
    )
    db.commit()

    zip_path = _archive(client, cfg, session.id).json()["bundle_path"]
    resp = _restore(client, cfg, zip_path)

    assert resp.status_code == 200
    rec = (
        db.query(Reconstruction)
        .filter(Reconstruction.session_id == resp.json()["session_id"])
        .one()
    )
    keyframes = [
        {"position": [0, 0, z], "target": [0, 0, 0], "time_s": z} for z in (0, 1)
    ]
    starts = {
        "mesh": lambda: mesh.start_mesh_export(rec.id, db),
        "flythrough": lambda: flythrough.start_flythrough_render(rec.id, db, keyframes),
        "semantic": lambda: semantic.start_semantic_labeling(rec.id, db),
        "ortho": lambda: orthomosaic_export.start_orthomosaic_export(rec.id, db),
    }
    restored = {name: getattr(rec, f"{name}_status") for name in outputs}
    errors = {name: getattr(rec, f"{name}_error") for name in outputs}
    refused = []
    with patch.object(mesh, "enqueue"), patch.object(flythrough, "enqueue"), \
         patch.object(semantic, "enqueue"):
        for name, start in starts.items():
            try:
                start()
            except AlreadyRunningError:
                refused.append(name)

    assert refused == []
    assert restored == dict.fromkeys(outputs, "failed")
    assert errors == dict.fromkeys(outputs, "Archived while still running; start it again")


def test_restore_leaves_finished_and_absent_output_statuses_alone(client, tmp_path):
    cfg = _cfg(tmp_path)
    db = _db(client)
    finished = {
        "mesh_status": "complete",
        "flythrough_status": "cancelled",
        "semantic_status": "failed",
        "semantic_error": "no labels",
    }
    zip_path = _crafted_bundle(
        tmp_path,
        reconstructions=[
            {"id": 1, "status": "complete", **finished},
            {"id": 2, "status": "complete"},  # older bundle without the output columns
        ],
    )

    resp = _restore(client, cfg, str(zip_path))

    assert resp.status_code == 200
    done, old = (
        db.query(Reconstruction)
        .filter(Reconstruction.session_id == resp.json()["session_id"])
        .order_by(Reconstruction.id)
        .all()
    )
    assert {key: getattr(done, key) for key in finished} == finished
    assert done.mesh_error is None
    assert (old.mesh_status, old.ortho_status, old.ortho_error) == (None, None, None)


_MANIFEST_TABLES = (
    "images", "footprints", "flight_logs", "flight_log_points", "flight_entries", "log_entries",
    "reconstructions", "reconstruction_frames", "annotations", "measurements",
    "frame_selections", "defects", "defect_images", "artifacts",
)


def _write_bundle(tmp_path, members: dict | None = None, **tables) -> Path:
    manifest = {"session": {"id": 1, "name": "crafted"}, **{t: [] for t in _MANIFEST_TABLES}}
    manifest["export_type"] = "session_archive_bundle"
    manifest.update(tables)
    path = tmp_path / "crafted.zip"
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("manifest.json", json.dumps(manifest))
        for name, data in (members or {}).items():
            zf.writestr(name, data)
    return path


def _restore_direct(tmp_path, db, path):
    from backend.services.session_bundle import restore_session_archive

    with patch("backend.services.session_bundle.get_config", return_value=_cfg(tmp_path)):
        return restore_session_archive(path, db)


def _assert_nothing_restored(tmp_path, db):
    db.rollback()
    for model in (SessionModel, Image, Reconstruction, Defect):
        assert db.query(model).count() == 0
    restored = tmp_path / "imports" / "restored_sessions"
    assert not restored.exists() or not [p for p in restored.rglob("*") if p.is_file()]


def _artifact(row_id: int, archive_path: str, table: str = "images") -> dict:
    return {"table": table, "row_id": row_id, "field": "filepath", "archive_path": archive_path}


def test_restore_drops_orphan_rows_and_resets_live_work(client, tmp_path):
    db = _db(client)
    bundle = _write_bundle(
        tmp_path,
        images=[{"id": 5, "filename": "../../a.jpg", "filepath": "/etc/passwd"}],
        footprints=[{"id": 1, "image_id": 99}],
        flight_logs=[{"id": 2, "filename": "log.bin", "format": "dji"}],
        flight_log_points=[{"id": 1, "flight_log_id": 99, "latitude": 1.0, "longitude": 2.0}],
        reconstructions=[{"id": 3, "status": "running_colmap", "mesh_status": "running"}],
        reconstruction_frames=[{"reconstruction_id": 3, "image_id": 99}],
        annotations=[{"id": 1, "reconstruction_id": 99}],
        measurements=[{"id": 1, "reconstruction_id": 99}],
        frame_selections=[{"image_id": 99}],
        defect_images=[{"defect_id": 99, "image_id": 5}],
    )

    result = _restore_direct(tmp_path, db, bundle)

    assert (result["image_count"], result["reconstruction_count"]) == (1, 1)
    image = db.query(Image).one()
    root = tmp_path / "imports" / "restored_sessions" / str(result["session_id"])
    assert image.filepath == str(root / "missing" / "a.jpg")
    rec = db.query(Reconstruction).one()
    assert (rec.status, rec.step) == ("failed", "failed")
    assert rec.error_msg == "Archived while still running; start the reconstruction again"
    assert (rec.mesh_status, rec.mesh_error) == (
        "failed", "Archived while still running; start it again",
    )
    for model in (Footprint, FlightLogPoint, Annotation, Measurement, SessionFrameSelection):
        assert db.query(model).count() == 0
    assert db.query(DefectImage).count() == 0


@pytest.mark.parametrize(
    ("tables", "members", "error"),
    [
        (
            {"artifacts": [_artifact(5, "artifacts/images/5/filepath/a.jpg")]},
            {},
            KeyError,
        ),
        (
            {"artifacts": [_artifact(5, "artifacts/../../escape.bin")]},
            {"artifacts/../../escape.bin": b"x"},
            ValueError,
        ),
        (
            {
                "artifacts": [
                    _artifact(5, "artifacts/images/5/filepath/a.jpg"),
                    _artifact(6, "artifacts/images/6/filepath/b.jpg"),
                ]
            },
            {"artifacts/images/5/filepath/a.jpg": b"x"},
            KeyError,
        ),
        ({"defects": [{}]}, {}, KeyError),
    ],
    ids=["missing-member", "zip-slip", "half-way", "last-table-bad"],
)
def test_failed_restore_leaves_no_rows_or_files(client, tmp_path, tables, members, error):
    db = _db(client)
    images = [{"id": 5, "filename": "a.jpg"}, {"id": 6, "filename": "b.jpg"}]
    bundle = _write_bundle(tmp_path, members, images=images, **tables)

    with pytest.raises(error):
        _restore_direct(tmp_path, db, bundle)

    _assert_nothing_restored(tmp_path, db)


def test_restore_rejects_an_incomplete_bundle(client, tmp_path):
    db = _db(client)
    bundle = tmp_path / "partial.zip"
    manifest = {"export_type": "session_archive_bundle", "session": {"name": "p"}}
    manifest.update({t: [] for t in _MANIFEST_TABLES if t != "defects"})
    with zipfile.ZipFile(bundle, "w") as zf:
        zf.writestr("manifest.json", json.dumps(manifest))

    with pytest.raises(KeyError, match="defects"):
        _restore_direct(tmp_path, db, bundle)

    _assert_nothing_restored(tmp_path, db)


def _whole_manifest(**changes) -> str:
    manifest = {"export_type": "session_archive_bundle", "session": {"name": "p"}}
    manifest.update({t: [] for t in _MANIFEST_TABLES})
    manifest.update(changes)
    return json.dumps(manifest)


@pytest.mark.parametrize(
    ("members", "message"),
    [
        ([("notes.txt", "x")], "Not a session archive"),
        ([("manifest.json", "{x")], "Not a session archive"),
        ([("manifest.json", "[]")], "Not a session archive"),
        (
            [("manifest.json", _whole_manifest(export_type="webodm_package"))],
            "Not a session archive",
        ),
        ([("manifest.json", _whole_manifest(format_version=2))], "newer version"),
        ([("manifest.json", _whole_manifest(format_version="1"))], "Not a session archive"),
        (
            [("manifest.json", _whole_manifest()), ("manifest.json", _whole_manifest())],
            "same name",
        ),
    ],
    ids=["no-manifest", "not-json", "a-list", "other-export", "newer", "odd-version", "duplicate"],
)
@pytest.mark.filterwarnings("ignore:Duplicate name")
def test_restore_refuses_what_it_does_not_understand(client, tmp_path, members, message):
    db = _db(client)
    bundle = tmp_path / "refused.zip"
    with zipfile.ZipFile(bundle, "w") as zf:
        for name, data in members:
            zf.writestr(name, data)

    with (
        patch("backend.services.session_bundle._create_session") as create,
        pytest.raises(ValueError, match=message),
    ):
        _restore_direct(tmp_path, db, bundle)

    create.assert_not_called()
    _assert_nothing_restored(tmp_path, db)


@pytest.mark.parametrize("version", [{}, {"format_version": 1}], ids=["released", "current"])
def test_restore_opens_the_shapes_releases_wrote(client, tmp_path, version):
    """v2.0.0 to v3.5.0 wrote export_type and these tables, with no format_version."""
    db = _db(client)
    bundle = _write_bundle(tmp_path, **version)

    assert _restore_direct(tmp_path, db, bundle)["session_id"]


def test_restore_refuses_an_existing_destination_and_removes_the_session(client, tmp_path):
    db = _db(client)
    bundle = _write_bundle(tmp_path)
    taken = tmp_path / "taken"
    taken.mkdir()

    with (
        patch("backend.services.session_bundle._restore_root", return_value=taken),
        pytest.raises(ValueError, match="Restore destination already exists"),
    ):
        _restore_direct(tmp_path, db, bundle)

    _assert_nothing_restored(tmp_path, db)


@pytest.mark.parametrize(
    ("declared", "message"), [(1, "exceeds declared size"), (9, "truncated")]
)
def test_copy_zip_entry_removes_a_mis_sized_file(tmp_path, declared, message):
    import io

    from backend.services.session_bundle import _copy_zip_entry

    source = type("Zip", (), {"open": lambda self, info: io.BytesIO(b"four")})()
    info = zipfile.ZipInfo("a")
    info.file_size = declared
    dest = tmp_path / "out"

    with pytest.raises(zipfile.BadZipFile, match=message):
        _copy_zip_entry(source, info, dest)

    assert not dest.exists()
