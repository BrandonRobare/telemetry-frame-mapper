from __future__ import annotations

import io
import itertools
import json
import random
import zipfile

import pyproj
import pytest
import shapely
from shapely.geometry import box, mapping, shape
from shapely.ops import transform, unary_union

from backend.services.coverage import run_coverage
from backend.services.geometry import utm_crs_for

_POLYGON = '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,1],[0,0]]]}'


def _make_session_with_footprint():
    from backend.db.models import Footprint, Image
    from backend.db.models import Session as SM
    from backend.main import app

    db = app.state.test_db_session
    session = SM(name="exportable", folder_path="/tmp", photo_count=1, usable_count=1)
    db.add(session)
    db.commit()
    db.refresh(session)

    image = Image(session_id=session.id, filename="frame_001.jpg", filepath="/tmp/frame_001.jpg")
    db.add(image)
    db.commit()
    db.refresh(image)

    footprint = Footprint(
        image_id=image.id,
        geom_geojson=_POLYGON,
        ground_width_m=12.5,
        ground_height_m=9.5,
        heading_estimated=False,
    )
    db.add(footprint)
    db.commit()
    return session.id


def _make_coverage_run(session_id: int):
    from backend.db.models import CoverageRun, TargetArea
    from backend.main import app

    db = app.state.test_db_session
    target = TargetArea(name="field", geom_geojson=_POLYGON)
    db.add(target)
    db.commit()
    db.refresh(target)

    run = CoverageRun(
        target_area_id=target.id,
        session_ids=str(session_id),
        covered_area_m2=100.0,
        coverage_pct=75.0,
        gap_geojson=_POLYGON,
        overlap_geojson=(
            '{"type":"Polygon","coordinates":[[[0.1,0.1],[0.2,0.1],'
            '[0.2,0.2],[0.1,0.2],[0.1,0.1]]]}'
        ),
    )
    db.add(run)
    db.commit()
    db.refresh(run)
    return run.id


def test_create_target_area(client):
    body = {"name": "Field A", "geom_geojson": _POLYGON}
    resp = client.post("/target-areas", json=body)
    assert resp.status_code == 200
    assert resp.json()["id"] > 0


def test_list_target_areas(client):
    resp = client.get("/target-areas")
    assert resp.status_code == 200
    assert isinstance(resp.json(), list)


def test_delete_target_area(client):
    geojson = '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}'
    body = {"name": "ToDelete", "geom_geojson": geojson}
    area_id = client.post("/target-areas", json=body).json()["id"]
    assert client.delete(f"/target-areas/{area_id}").status_code == 200
    ids = [a["id"] for a in client.get("/target-areas").json()]
    assert area_id not in ids


def test_coverage_run_no_footprints(client):
    body = {"name": "Empty", "geom_geojson": _POLYGON}
    area_id = client.post("/target-areas", json=body).json()["id"]
    from backend.db.models import Session as SM
    from backend.main import app
    db = app.state.test_db_session
    s = SM(name="empty", folder_path="/tmp", photo_count=0, usable_count=0)
    db.add(s)
    db.commit()
    db.refresh(s)
    resp = client.post(f"/coverage/run?session_id={s.id}&target_area_id={area_id}")
    assert resp.status_code == 200
    assert resp.json()["coverage_pct"] == 0.0


def test_run_coverage_returns_gap_for_partial_footprint():
    target = {
        "type": "Polygon",
        "coordinates": [[
            [-81.0, 41.0],
            [-80.99, 41.0],
            [-80.99, 41.01],
            [-81.0, 41.01],
            [-81.0, 41.0],
        ]],
    }
    footprint = {
        "type": "Polygon",
        "coordinates": [[
            [-81.0, 41.0],
            [-80.995, 41.0],
            [-80.995, 41.01],
            [-81.0, 41.01],
            [-81.0, 41.0],
        ]],
    }

    result = run_coverage([json.dumps(footprint)], json.dumps(target))

    assert 45.0 < result["coverage_pct"] < 55.0
    assert result["covered_area_m2"] > 0
    assert result["gap_geojson"] is not None
    assert json.loads(result["gap_geojson"])["type"] == "Polygon"


def test_coverage_results(client):
    resp = client.get("/coverage/results?session_id=999999")
    assert resp.status_code == 200  # returns null/empty, not 404


def test_delete_target_area_not_found(client):
    resp = client.delete("/target-areas/999999")
    assert resp.status_code == 404


def test_export_footprints_geojson(client):
    session_id = _make_session_with_footprint()
    resp = client.get(f"/footprints/export?session_id={session_id}&format=geojson")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("application/geo+json")
    body = resp.json()
    assert body["type"] == "FeatureCollection"
    assert body["features"][0]["properties"]["filename"] == "frame_001.jpg"


def test_export_footprints_kmz(client):
    session_id = _make_session_with_footprint()
    resp = client.get(f"/footprints/export?session_id={session_id}&format=kmz")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("application/vnd.google-earth.kmz")
    with zipfile.ZipFile(io.BytesIO(resp.content)) as archive:
        assert archive.namelist() == [f"session_{session_id}_footprints.kml"]
        assert "frame_001.jpg" in archive.read(archive.namelist()[0]).decode()


def test_export_latest_coverage_geojson(client):
    session_id = _make_session_with_footprint()
    run_id = _make_coverage_run(session_id)
    resp = client.get(f"/coverage/results/export?session_id={session_id}&format=geojson")
    assert resp.status_code == 200
    body = resp.json()
    assert [feature["properties"]["kind"] for feature in body["features"]] == [
        "coverage_gap",
        "coverage_overlap",
    ]
    assert body["features"][0]["properties"]["coverage_run_id"] == run_id


def test_export_coverage_kml(client):
    session_id = _make_session_with_footprint()
    run_id = _make_coverage_run(session_id)
    resp = client.get(f"/coverage/{run_id}/export?format=kml")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("application/vnd.google-earth.kml+xml")
    assert "coverage_gap" in resp.text
    assert "<Polygon>" in resp.text


def _pairwise_overlap(footprints: list[str], target: str) -> str | None:
    """Reference: intersect every pair, in the order itertools yields them."""
    centroid = shape(json.loads(target)).centroid
    utm = utm_crs_for(centroid.x, centroid.y)
    to_utm = pyproj.Transformer.from_crs("EPSG:4326", utm, always_xy=True).transform
    to_wgs84 = pyproj.Transformer.from_crs(utm, "EPSG:4326", always_xy=True).transform
    polys = [transform(to_utm, shape(json.loads(g))) for g in footprints]
    pieces = [a.intersection(b) for a, b in itertools.combinations(polys, 2)]
    pieces = [p for p in pieces if not p.is_empty]
    if not pieces:
        return None
    return json.dumps(mapping(transform(to_wgs84, unary_union(pieces))))


def _rect(x: float, y: float, w: float = 5e-4, h: float = 3e-4) -> str:
    """Rectangle with its corner x, y ten-thousandths of a degree from (10, 45)."""
    x, y = 10 + x * 1e-4, 45 + y * 1e-4
    return json.dumps(mapping(box(x, y, x + w, y + h)))


def _random_rects(seed: int, n: int, spread: float) -> list[str]:
    r = random.Random(seed)
    return [
        _rect(r.uniform(0, spread), r.uniform(0, spread), r.uniform(1e-4, 8e-4),
              r.uniform(1e-4, 8e-4))
        for _ in range(n)
    ]


@pytest.mark.parametrize(
    "footprints",
    [
        pytest.param([_rect(0, 0)], id="single"),
        pytest.param([_rect(0, 0), _rect(50, 50)], id="disjoint"),
        pytest.param([_rect(0, 0), _rect(5, 0)], id="shared-edge"),
        pytest.param([_rect(0, 0), _rect(5, 3)], id="shared-corner"),
        pytest.param([_rect(0, 0)] * 4, id="identical"),
        pytest.param([_rect(0, 0), '{"type":"Polygon","coordinates":[]}', _rect(1, 1)], id="empty"),
        # Self-touching ring along one edge: invalid, but GEOS can still overlay it.
        pytest.param(
            [
                '{"type":"Polygon","coordinates":[[[10,45],[10.0004,45],[10.0002,45],'
                "[10.0002,45.0003],[10,45.0003],[10,45]]]}",
                _rect(1, 1),
            ],
            id="invalid",
        ),
        pytest.param(_random_rects(0, 60, 20), id="random-sparse"),
        pytest.param(_random_rects(1, 40, 2), id="random-dense"),
    ],
)
def test_overlap_matches_pairwise_reference(footprints):
    target = _rect(0, 0, 3e-3, 3e-3)

    result = run_coverage(footprints, target)

    assert result["overlap_geojson"] == _pairwise_overlap(footprints, target)


def test_overlap_only_intersects_neighbouring_footprints(monkeypatch):
    pairs = []
    real = shapely.intersection

    def counting(a, b, **kwargs):
        out = real(a, b, **kwargs)
        pairs.append(getattr(out, "size", 1))
        return out

    monkeypatch.setattr(shapely, "intersection", counting)
    # A strip in which each footprint reaches only its two neighbours.
    run_coverage([_rect(i * 4, 0) for i in range(100)], _rect(0, 0, 4e-2, 3e-4))

    assert sum(pairs) < 3 * 100
