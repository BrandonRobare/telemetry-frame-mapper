"""Integration tests for GCP accuracy and checkpoint validation endpoints."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from backend.db.models import Image, Reconstruction, ReconstructionFrame
from backend.db.models import Session as SessionModel
from backend.services.colmap_io import ColmapCamera


def _db(client):
    from backend.main import app

    return app.state.test_db_session


_SAMPLE_GEO_TRANSFORM = json.dumps(
    {
        "scale": 1.0,
        "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        "translation": [500000.0, 4500000.0, 100.0],
        "utm_zone": "17N",
        "utm_origin": [0.0, 0.0],
    }
)


# ---------------------------------------------------------------------------
#  GCP accuracy report endpoint
# ---------------------------------------------------------------------------


def test_gcp_accuracy_report_no_completed_reconstruction(client):
    db = _db(client)
    session = SessionModel(name="NoRec", folder_path="/tmp/norec")
    db.add(session)
    db.commit()
    db.refresh(session)

    resp = client.post(
        f"/georeferencing/sessions/{session.id}/accuracy-report",
        json={
            "points": [
                {
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "reconstructed_x": 0,
                    "reconstructed_y": 0,
                    "reconstructed_z": 0,
                }
            ]
        },
    )
    assert resp.status_code == 404
    assert "No completed reconstruction" in resp.json()["detail"]


def test_gcp_accuracy_report_no_geo_transform(client):
    db = _db(client)
    session = SessionModel(name="NoGeo", folder_path="/tmp/nogeo")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="quick",
        frames_used=5,
        geo_transform=None,
    )
    db.add(rec)
    db.commit()

    resp = client.post(
        f"/georeferencing/sessions/{session.id}/accuracy-report",
        json={
            "points": [
                {
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "reconstructed_x": 0,
                    "reconstructed_y": 0,
                    "reconstructed_z": 0,
                }
            ]
        },
    )
    assert resp.status_code == 400
    assert "geo-transform" in resp.json()["detail"]


def test_gcp_accuracy_report_missing_session(client):
    resp = client.post(
        "/georeferencing/sessions/99999/accuracy-report",
        json={
            "points": [
                {
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "reconstructed_x": 0,
                    "reconstructed_y": 0,
                    "reconstructed_z": 0,
                }
            ]
        },
    )
    assert resp.status_code == 404


def test_gcp_accuracy_report_valid(client):
    db = _db(client)
    session = SessionModel(name="GCPTest", folder_path="/tmp/gcptest")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="quick",
        frames_used=5,
        geo_transform=_SAMPLE_GEO_TRANSFORM,
    )
    db.add(rec)
    db.commit()

    resp = client.post(
        f"/georeferencing/sessions/{session.id}/accuracy-report",
        json={
            "points": [
                {
                    "label": "A",
                    "x": 500000.0,
                    "y": 4500000.0,
                    "z": 100.0,
                    "reconstructed_x": 500000.0,
                    "reconstructed_y": 4500000.0,
                    "reconstructed_z": 100.0,
                },
                {
                    "label": "B",
                    "x": 500003.0,
                    "y": 4500004.0,
                    "z": 100.0,
                    "reconstructed_x": 500000.0,
                    "reconstructed_y": 4500000.0,
                    "reconstructed_z": 100.0,
                },
            ]
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["point_count"] == 2
    assert "rmse" in data
    assert data["rmse"]["3d_m"] is not None
    assert len(data["residuals"]) == 2
    # Point A at exactly the translation: 3d distance = 0
    assert data["residuals"][0]["distance_3d_m"] == 0.0
    # Point B: dx=3, dy=4, dz=0 → distance 5.0
    assert data["residuals"][1]["distance_3d_m"] == 5.0


def test_gcp_accuracy_report_empty_points_rejected(client):
    db = _db(client)
    session = SessionModel(name="EmptyPoints", folder_path="/tmp/emptypoints")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="quick",
        frames_used=5,
        geo_transform=_SAMPLE_GEO_TRANSFORM,
    )
    db.add(rec)
    db.commit()

    resp = client.post(
        f"/georeferencing/sessions/{session.id}/accuracy-report",
        json={"points": []},
    )
    assert resp.status_code == 422


# ---------------------------------------------------------------------------
#  Quality scorecard endpoint
# ---------------------------------------------------------------------------


def test_quality_scorecard_no_reconstruction(client):
    resp = client.get("/reconstruction/99999/quality-scorecard")
    assert resp.status_code == 404


def test_quality_scorecard_not_complete(client):
    db = _db(client)
    session = SessionModel(name="ScorecardPending", folder_path="/tmp/scpending")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(session_id=session.id, status="pending", preset="quick")
    db.add(rec)
    db.commit()
    db.refresh(rec)

    resp = client.get(f"/reconstruction/{rec.id}/quality-scorecard")
    assert resp.status_code == 202


def test_quality_scorecard_complete(client):
    db = _db(client)
    session = SessionModel(name="ScorecardOK", folder_path="/tmp/scok")
    db.add(session)
    db.commit()
    db.refresh(session)

    img = Image(
        session_id=session.id,
        filename="f001.jpg",
        filepath="/tmp/f001.jpg",
        usable=True,
        latitude=35.0,
        longitude=-80.0,
    )
    db.add(img)
    db.commit()
    db.refresh(img)

    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="full",
        frames_used=1,
        frames_registered=1,
        gaussian_count=120000,
        psnr=28.3,
        ssim=0.88,
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)

    rf = ReconstructionFrame(
        reconstruction_id=rec.id,
        image_id=img.id,
        colmap_error_px=0.75,
    )
    db.add(rf)
    db.commit()

    resp = client.get(f"/reconstruction/{rec.id}/quality-scorecard")
    assert resp.status_code == 200
    data = resp.json()

    assert data["reconstruction_id"] == rec.id
    assert data["frame_counts"]["frames_used"] == 1
    assert data["frame_counts"]["registration_completeness_pct"] == 100.0
    assert data["density"]["gaussian_count"] == 120000
    assert data["reprojection_error"]["mean_px"] == 0.75
    assert data["quality"]["psnr_final"] == 28.3


def test_calibration_drift_report_is_unavailable_when_sparse_model_is_missing(client):
    db = _db(client)
    session = SessionModel(name="CalibrationReport", folder_path="/tmp/calibration-report")
    db.add(session)
    db.commit()
    db.refresh(session)
    rec = Reconstruction(session_id=session.id, status="complete", colmap_dir="/tmp/missing-colmap")
    db.add(rec)
    db.commit()
    db.refresh(rec)

    resp = client.get(f"/reconstruction/{rec.id}/calibration-drift-report")

    assert resp.status_code == 200
    assert resp.json()["status"] == "unavailable"


def test_calibration_drift_report_uses_largest_fragmented_sparse_model(
    client, tmp_path, monkeypatch
):
    """A sparse/1 winner must not be hidden behind the old sparse/0 path."""
    db = _db(client)
    session = SessionModel(name="FragmentedCalibration", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.refresh(session)
    colmap_dir = tmp_path / "colmap"
    sparse = colmap_dir / "sparse"
    for name, image_count in (("0", 1), ("1", 2)):
        model_dir = sparse / name
        model_dir.mkdir(parents=True)
        (model_dir / "images.txt").write_text(
            "".join(
                f"{index} 1 0 0 0 0 0 0 1 frame_{index}.jpg\n"
                for index in range(1, image_count + 1)
            )
        )
    rec = Reconstruction(session_id=session.id, status="complete", colmap_dir=str(colmap_dir))
    db.add(rec)
    db.commit()
    db.refresh(rec)
    selected: list[Path] = []

    def fake_read_model(path):
        selected.append(path)
        return type(
            "Model",
            (),
            {
                "cameras": {
                    1: ColmapCamera(1, "PINHOLE", 100, 100, np.array([50, 50, 50, 50])),
                    2: ColmapCamera(2, "PINHOLE", 100, 100, np.array([50, 50, 50, 50])),
                }
            },
        )()

    monkeypatch.setattr("backend.routers.reconstruction.quality.read_model", fake_read_model)

    resp = client.get(f"/reconstruction/{rec.id}/calibration-drift-report")

    assert resp.status_code == 200
    assert resp.json()["available"] is True
    assert selected == [sparse / "1"]


# ---------------------------------------------------------------------------
#  Checkpoint validation endpoint
# ---------------------------------------------------------------------------


def test_validate_checkpoints_no_reconstruction(client):
    resp = client.post(
        "/reconstruction/99999/validate-checkpoints",
        json={
            "points": [
                {
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "reconstructed_x": 0,
                    "reconstructed_y": 0,
                    "reconstructed_z": 0,
                }
            ]
        },
    )
    assert resp.status_code == 404


def test_validate_checkpoints_not_complete(client):
    db = _db(client)
    session = SessionModel(name="CheckPending", folder_path="/tmp/chkpending")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(session_id=session.id, status="pending", preset="quick")
    db.add(rec)
    db.commit()
    db.refresh(rec)

    resp = client.post(
        f"/reconstruction/{rec.id}/validate-checkpoints",
        json={
            "points": [
                {
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "reconstructed_x": 0,
                    "reconstructed_y": 0,
                    "reconstructed_z": 0,
                }
            ]
        },
    )
    assert resp.status_code == 202


def test_validate_checkpoints_no_surface_available(client):
    db = _db(client)
    session = SessionModel(name="CheckNoSurface", folder_path="/tmp/chnosurface")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="quick",
        frames_used=5,
        splat_path=None,
        mesh_glb_path=None,
        pointcloud_path=None,
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)

    resp = client.post(
        f"/reconstruction/{rec.id}/validate-checkpoints",
        json={
            "points": [
                {
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "reconstructed_x": 0,
                    "reconstructed_y": 0,
                    "reconstructed_z": 0,
                }
            ]
        },
    )
    assert resp.status_code == 422
    assert "No surface source" in resp.json()["detail"]


@pytest.mark.parametrize(
    ("column", "filename", "payload", "source"),
    [
        ("mesh_glb_path", "mesh.glb", b"glTF\x02\x00\x00\x00truncated", "mesh"),
        ("splat_path", "splat.ply", b"ply\nformat ascii 1.0\nend_header\n", "splat"),
    ],
)
def test_validate_checkpoints_unreadable_surface_reports_the_reason(
    client, tmp_path, column, filename, payload, source
):
    """A corrupt surface artifact is a 422 naming the read error, not a 500 or 'no source'."""
    surface = tmp_path / filename
    surface.write_bytes(payload)

    db = _db(client)
    session = SessionModel(name="CheckCorrupt", folder_path="/tmp/chkcorrupt")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="quick",
        frames_used=5,
        **{column: str(surface)},
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)

    resp = client.post(
        f"/reconstruction/{rec.id}/validate-checkpoints",
        json={"points": [{"x": 0, "y": 0, "z": 0}]},
    )

    assert resp.status_code == 422
    detail = resp.json()["detail"]
    assert f"Could not read the {source} surface ({filename})" in detail
    assert "No surface source" not in detail
    assert str(tmp_path) not in detail


def test_validate_checkpoints_empty_points_rejected(client):
    db = _db(client)
    session = SessionModel(name="CheckEmpty", folder_path="/tmp/chkempty")
    db.add(session)
    db.commit()
    db.refresh(session)

    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="quick",
        frames_used=5,
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)

    resp = client.post(
        f"/reconstruction/{rec.id}/validate-checkpoints",
        json={"points": []},
    )
    assert resp.status_code == 422


def test_validate_checkpoints_refuses_reconstruction_without_geo_transform(client, tmp_path):
    """Surveyed checkpoints cannot be compared with a non-georeferenced surface (#950)."""
    from backend.services import ply_io

    splat = tmp_path / "splat.ply"
    ply_io.write_3dgs_ply(
        splat,
        ply_io.GaussianCloud(
            means=np.zeros((2, 3), dtype=np.float32),
            sh0=np.zeros((2, 3), dtype=np.float32),
            shN=np.zeros((2, 0, 3), dtype=np.float32),
            opacities=np.zeros(2, dtype=np.float32),
            scales=np.zeros((2, 3), dtype=np.float32),
            quats=np.zeros((2, 4), dtype=np.float32),
        ),
    )
    db = _db(client)
    session = SessionModel(name="CheckNoGeo", folder_path="/tmp/chknogeo")
    db.add(session)
    db.commit()
    db.refresh(session)
    rec = Reconstruction(
        session_id=session.id,
        status="complete",
        preset="quick",
        frames_used=5,
        splat_path=str(splat),
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)

    resp = client.post(
        f"/reconstruction/{rec.id}/validate-checkpoints",
        json={"points": [{"x": 0, "y": 0, "z": 0}]},
    )

    assert resp.status_code == 422
    assert "not georeferenced" in resp.json()["detail"]
