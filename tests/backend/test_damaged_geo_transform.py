"""A damaged stored geo-transform is refused with a plain message, by every reader."""

from __future__ import annotations

import json
from unittest.mock import patch

import pytest

from backend.db.models import Reconstruction
from backend.db.models import Session as SessionModel
from backend.routers.export import _coverage_gap_records
from backend.services.reconstruction.georef import (
    DamagedGeoTransformError,
    NotGeoreferencedError,
    _extract_geo_transform,
    _load_geo_transform_for_reconstruction,
    _require_geo_transform,
)
from tests.conftest import TestSessionLocal, patch_router_config

_GOOD = {
    "scale": 1.0,
    "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    "translation": [0.0, 0.0, 0.0],
    "utm_zone": "17N",
    "utm_origin": [500000.0, 4000000.0],
}


def _without(key: str) -> str:
    return json.dumps({k: v for k, v in _GOOD.items() if k != key})


_DAMAGED = {
    "not-json": "{x",
    "a-list": "[1, 2]",
    "a-number": "3",
    "missing-scale": _without("scale"),
    "missing-zone": _without("utm_zone"),
    "missing-origin": _without("utm_origin"),
    "bad-zone": json.dumps({**_GOOD, "utm_zone": "99N"}),
    "text-scale": json.dumps({**_GOOD, "scale": "1"}),
    "zero-scale": json.dumps({**_GOOD, "scale": 0}),
    "short-translation": json.dumps({**_GOOD, "translation": [0, 0]}),
    "short-rotation": json.dumps({**_GOOD, "rotation": [[1, 0, 0], [0, 1, 0]]}),
    "infinite-origin": json.dumps({**_GOOD, "utm_origin": [float("inf"), 0]}),
    "nan-rotation": json.dumps({**_GOOD, "rotation": [[float("nan"), 0, 0]] * 3}),
    "huge-integer": json.dumps({**_GOOD, "scale": 10**400}),
}


@pytest.fixture(params=_DAMAGED.values(), ids=_DAMAGED.keys())
def damaged(request) -> str:
    return request.param


def test_every_loader_refuses_a_damaged_transform(damaged, tmp_path):
    (tmp_path / "geo_transform.json").write_text(damaged)
    with pytest.raises(DamagedGeoTransformError, match="damaged"):
        _load_geo_transform_for_reconstruction(Reconstruction(geo_transform=damaged))
    with pytest.raises(DamagedGeoTransformError, match="damaged"):
        _load_geo_transform_for_reconstruction(Reconstruction(colmap_dir=str(tmp_path)))
    with pytest.raises(DamagedGeoTransformError, match="damaged"):
        _extract_geo_transform(tmp_path)
    with pytest.raises(NotGeoreferencedError, match="damaged"):
        _require_geo_transform(damaged, "Testing", 7)


def test_a_good_transform_still_loads():
    assert (
        _load_geo_transform_for_reconstruction(Reconstruction(geo_transform=json.dumps(_GOOD)))
        == _GOOD
    )
    assert _require_geo_transform(_GOOD, "Testing") == _GOOD


def _stored(**columns) -> tuple[int, int]:
    """A complete reconstruction with a damaged column: (session id, reconstruction id)."""
    columns.setdefault("geo_transform", "[1]")
    with TestSessionLocal() as db:
        session = SessionModel(name="damaged")
        db.add(session)
        db.flush()
        rec = Reconstruction(session_id=session.id, status="complete", **columns)
        db.add(rec)
        db.commit()
        return session.id, rec.id


def test_routes_say_the_transform_is_damaged(client):
    session_id, rec_id = _stored()

    shown = client.get(f"/reconstruction/{rec_id}/geo-transform")
    report = client.post(
        f"/georeferencing/sessions/{session_id}/accuracy-report",
        json={
            "points": [
                {
                    k: 0
                    for k in (
                        "x",
                        "y",
                        "z",
                        "reconstructed_x",
                        "reconstructed_y",
                        "reconstructed_z",
                    )
                }
            ]
        },
    )

    for response in (shown, report):
        assert response.status_code == 500, response.text
        assert "damaged" in response.json()["detail"]


def test_mesh_bundle_says_the_transform_is_damaged(client, tmp_path):
    glb = tmp_path / "mesh.glb"
    glb.write_bytes(b"glb")
    _, rec_id = _stored(mesh_glb_path=str(glb))

    with patch_router_config() as cfg:
        cfg.return_value.exports_dir = str(tmp_path)
        response = client.get(f"/reconstruction/{rec_id}/download-bundle")

    assert response.status_code == 422, response.text
    assert "damaged" in response.json()["detail"]


def test_point_cloud_download_says_the_transform_is_damaged(client, tmp_path):
    splat = tmp_path / "splat.ply"
    splat.write_bytes(b"ply")
    _, rec_id = _stored(colmap_dir=str(tmp_path), splat_path=str(splat))

    with (
        patch_router_config() as cfg,
        patch(
            "backend.routers.reconstruction.downloads._export_point_cloud",
            side_effect=DamagedGeoTransformError("The stored geo-transform is damaged"),
        ),
    ):
        cfg.return_value.exports_dir = str(tmp_path)
        response = client.get(f"/reconstruction/{rec_id}/pointcloud")

    assert response.status_code == 422, response.text
    assert "damaged" in response.json()["detail"]


def test_geopackage_does_not_drop_the_gap_layer_quietly(tmp_path):
    rec = Reconstruction(geo_transform="[1]", coverage_gaps_path=str(tmp_path / "gaps.json"))
    (tmp_path / "gaps.json").write_text("[]")

    with pytest.raises(DamagedGeoTransformError):
        _coverage_gap_records(rec)
