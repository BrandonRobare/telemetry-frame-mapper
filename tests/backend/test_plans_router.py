from __future__ import annotations

import json
import math
import xml.etree.ElementTree as ET
from itertools import pairwise
from pathlib import Path

import pytest
from shapely.geometry import MultiPolygon, Polygon, box, mapping

from backend.core.config import get_config
from backend.db.models import CoverageRun, MissionPlan, TargetArea
from backend.main import app
from backend.services import mission_planner
from backend.services.terrain import ElevationResult, NoopTerrainService, TerrainService


def _make_target_area(client, name="Plan Area"):
    body = {
        "name": name,
        "geom_geojson": (
            '{"type":"Polygon","coordinates":[[[-80.5,35.0],[-80.4,35.0],'
            '[-80.4,35.1],[-80.5,35.1],[-80.5,35.0]]]}'
        ),
    }
    resp = client.post("/target-areas", json=body)
    assert resp.status_code == 200
    return resp.json()


def test_generate_plan(client):
    area = _make_target_area(client)
    body = {
        "target_area_id": area["id"],
        "altitude_ft": 200,
        "side_overlap_pct": 0.7,
        "forward_overlap_pct": 0.8,
    }
    resp = client.post("/plans/generate", json=body)
    assert resp.status_code == 200
    data = resp.json()
    assert data["lane_count"] > 0
    assert data["outside_transits"] == []
    assert "kml_path" in data
    assert "id" in data


@pytest.mark.parametrize("from_gaps", [False, True])
def test_disconnected_plan_reports_crossings_batteries_and_exports(client, from_gaps, monkeypatch):
    monkeypatch.setattr(get_config(), "battery_range_m", 750)
    islands = MultiPolygon([box(0, 0, 0.0001, 0.001), box(0.002, 0, 0.0021, 0.001)])
    geo = json.dumps(mapping(islands))
    body = {"altitude_ft": 200, "side_overlap_pct": 0.7, "forward_overlap_pct": 0.8}
    if from_gaps:
        run = _make_coverage_run()
        run.gap_geojson = geo
        app.state.test_db_session.commit()
        body["coverage_run_id"] = run.id
        route = "/plans/generate-from-gaps"
    else:
        target = client.post("/target-areas/", json={"name": "Islands", "geom_geojson": geo})
        body["target_area_id"] = target.json()["id"]
        route = "/plans/generate"

    response = client.post(route, json=body)
    assert response.status_code == 200
    plan = response.json()
    assert plan["outside_transits"] == [0]
    assert plan["total_distance_m"] == 445.3
    assert plan["batteries_estimated"] == round(445.3 / 750, 2)
    url = f"/plans/{plan['id']}"
    validation = client.post(f"{url}/validate").json()
    assert any("outside" in warning for warning in validation["warnings"])
    for suffix in ("kml", "gpx", "segments/0/kml", "segments/0/gpx"):
        download = client.get(f"{url}/{suffix}")
        assert download.status_code == 200
        assert b"outside the survey area from lane 1 to lane 2" in download.content


def test_generate_plan_missing_area(client):
    body = {
        "target_area_id": 999999,
        "altitude_ft": 200,
        "side_overlap_pct": 0.7,
        "forward_overlap_pct": 0.8,
    }
    resp = client.post("/plans/generate", json=body)
    assert resp.status_code == 404


def test_download_kml_not_found(client):
    resp = client.get("/plans/999999/kml")
    assert resp.status_code == 404


def test_download_kml(client):
    area = _make_target_area(client, name="KML Area")
    body = {
        "target_area_id": area["id"],
        "altitude_ft": 150,
        "side_overlap_pct": 0.65,
        "forward_overlap_pct": 0.75,
    }
    plan = client.post("/plans/generate", json=body).json()
    resp = client.get(f"/plans/{plan['id']}/kml")
    assert resp.status_code == 200
    assert "kml" in resp.headers["content-type"]
    assert b"<kml" in resp.content


def test_download_gpx_not_found(client):
    resp = client.get("/plans/999999/gpx")
    assert resp.status_code == 404


def test_download_gpx(client):
    area = _make_target_area(client, name="GPX Area")
    body = {
        "target_area_id": area["id"],
        "altitude_ft": 100,
        "side_overlap_pct": 0.6,
        "forward_overlap_pct": 0.7,
    }
    plan = client.post("/plans/generate", json=body).json()
    resp = client.get(f"/plans/{plan['id']}/gpx")
    assert resp.status_code == 200
    assert "gpx" in resp.headers["content-type"]
    assert b"<gpx" in resp.content


def test_generate_plan_invalid_overlap(client):
    area = _make_target_area(client, name="Invalid Overlap")
    body = {
        "target_area_id": area["id"],
        "altitude_ft": 200,
        "side_overlap_pct": 1.0,  # invalid — must be < 1.0
        "forward_overlap_pct": 0.8,
    }
    resp = client.post("/plans/generate", json=body)
    assert resp.status_code == 422


def test_generate_plan_invalid_forward_overlap(client):
    area = _make_target_area(client, name="Invalid Forward Overlap")
    body = {
        "target_area_id": area["id"],
        "altitude_ft": 200,
        "side_overlap_pct": 0.7,
        "forward_overlap_pct": 1.0,
    }
    resp = client.post("/plans/generate", json=body)
    assert resp.status_code == 422


def _make_coverage_run(name="Gap Area") -> CoverageRun:
    db = app.state.test_db_session
    target = TargetArea(
        name=name,
        geom_geojson=(
            '{"type":"Polygon","coordinates":[[[-80.5,35.0],[-80.4,35.0],'
            '[-80.4,35.1],[-80.5,35.1],[-80.5,35.0]]]}'
        ),
    )
    db.add(target)
    db.commit()
    db.refresh(target)
    run = CoverageRun(target_area_id=target.id, session_ids="", gap_geojson=target.geom_geojson)
    db.add(run)
    db.commit()
    db.refresh(run)
    return run


@pytest.mark.parametrize("value", [-0.1, -1, 1.0, 1.5])
@pytest.mark.parametrize("field", ["side_overlap_pct", "forward_overlap_pct"])
def test_generate_plan_rejects_overlap_outside_zero_to_one(client, field, value):
    """A negative overlap spaced lanes wider than the camera footprint, leaving
    coverage gaps in a plan that still reported success (#949)."""
    area = _make_target_area(client, name=f"Overlap {field} {value}")
    body = {
        "target_area_id": area["id"],
        "altitude_ft": 200,
        "side_overlap_pct": 0.7,
        "forward_overlap_pct": 0.8,
        field: value,
    }
    resp = client.post("/plans/generate", json=body)
    assert resp.status_code == 422


@pytest.mark.parametrize("value", [-0.1, -1, 1.0, 1.5])
@pytest.mark.parametrize("field", ["side_overlap_pct", "forward_overlap_pct"])
def test_generate_from_gaps_rejects_overlap_outside_zero_to_one(client, field, value):
    run = _make_coverage_run(name=f"Gap overlap {field} {value}")
    body = {
        "coverage_run_id": run.id,
        "altitude_ft": 200,
        "side_overlap_pct": 0.7,
        "forward_overlap_pct": 0.8,
        field: value,
    }
    resp = client.post("/plans/generate-from-gaps", json=body)
    assert resp.status_code == 422


@pytest.mark.parametrize("field", ["side_overlap_pct", "forward_overlap_pct"])
def test_generate_plan_accepts_zero_overlap(client, field):
    area = _make_target_area(client, name=f"Zero {field}")
    body = {
        "target_area_id": area["id"],
        "altitude_ft": 200,
        "side_overlap_pct": 0.7,
        "forward_overlap_pct": 0.8,
        field: 0,
    }
    resp = client.post("/plans/generate", json=body)
    assert resp.status_code == 200


@pytest.mark.parametrize("altitude_ft", [0, -1])
def test_generate_plan_rejects_non_positive_altitude(client, altitude_ft):
    response = client.post(
        "/plans/generate",
        json={
            "target_area_id": 999999,
            "altitude_ft": altitude_ft,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    )
    assert response.status_code == 422


@pytest.mark.parametrize("altitude_ft", [0, -1])
def test_generate_from_gaps_rejects_non_positive_altitude(client, altitude_ft):
    response = client.post(
        "/plans/generate-from-gaps",
        json={
            "coverage_run_id": 999999,
            "altitude_ft": altitude_ft,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    )
    assert response.status_code == 422


def test_generate_plan_rejects_near_zero_lane_spacing(client):
    area = _make_target_area(client, name="Near Zero Spacing")
    response = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.9999999,
            "forward_overlap_pct": 0.8,
        },
    )
    assert response.status_code == 422
    assert "too many lanes" in response.json()["detail"]


def test_generate_from_gaps_rejects_near_zero_lane_spacing(client):
    db = app.state.test_db_session
    target = TargetArea(
        name="Near Zero Gap Spacing",
        geom_geojson=(
            '{"type":"Polygon","coordinates":[[[-80.5,35.0],[-80.4,35.0],'
            '[-80.4,35.1],[-80.5,35.1],[-80.5,35.0]]]}'
        ),
    )
    db.add(target)
    db.commit()
    db.refresh(target)
    run = CoverageRun(target_area_id=target.id, session_ids="", gap_geojson=target.geom_geojson)
    db.add(run)
    db.commit()
    db.refresh(run)

    response = client.post(
        "/plans/generate-from-gaps",
        json={
            "coverage_run_id": run.id,
            "altitude_ft": 200,
            "side_overlap_pct": 0.9999999,
            "forward_overlap_pct": 0.8,
        },
    )
    assert response.status_code == 422
    assert "too many lanes" in response.json()["detail"]


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


def test_validate_plan_ok(client):
    area = _make_target_area(client, name="Validate Plan Area")
    plan = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    ).json()

    resp = client.post(f"/plans/{plan['id']}/validate")
    assert resp.status_code == 200
    data = resp.json()
    assert data["plan_id"] == plan["id"]
    assert data["valid"] is True
    assert isinstance(data["warnings"], list)
    assert data["violations"] == []
    assert isinstance(data["info"], list)


def test_validate_plan_reports_terrain_unavailable_without_dem(client):
    """No DEM is configured in the test environment, so the RTH/terrain checks
    degrade to an informational message rather than a warning or violation."""
    area = _make_target_area(client, name="Terrain Info Area")
    plan = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    ).json()

    resp = client.post(f"/plans/{plan['id']}/validate")
    assert resp.status_code == 200
    data = resp.json()
    assert any("Terrain data unavailable" in msg for msg in data["info"])


def test_validate_plan_not_found(client):
    resp = client.post("/plans/999999/validate")
    assert resp.status_code == 404


def test_validate_plan_no_lanes(client):
    area = _make_target_area(client)
    db = app.state.test_db_session
    plan = MissionPlan(target_area_id=area["id"], lanes_geojson=None)
    db.add(plan)
    db.commit()
    db.refresh(plan)

    response = client.post(f"/plans/{plan.id}/validate")

    assert response.status_code == 422
    assert response.json()["detail"] == "Plan has no lane geometry"


# ---------------------------------------------------------------------------
# Battery estimate in plan response
# ---------------------------------------------------------------------------


def test_plan_includes_battery_estimate(client):
    area = _make_target_area(client, name="Battery Area")
    plan = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    ).json()
    assert "batteries_estimated" in plan
    assert plan["batteries_estimated"] is not None
    assert plan["batteries_estimated"] > 0


# ---------------------------------------------------------------------------
# Segmentation
# ---------------------------------------------------------------------------


def test_get_segments(client):
    area = _make_target_area(client, name="Segment Area")
    plan = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    ).json()

    resp = client.get(f"/plans/{plan['id']}/segments")
    assert resp.status_code == 200
    segments = resp.json()
    assert isinstance(segments, list)
    assert len(segments) > 0
    for seg in segments:
        assert "index" in seg
        assert "from_lane" in seg
        assert "to_lane" in seg
        assert "distance_m" in seg
        assert "kml_path" in seg
        assert "gpx_path" in seg


def test_get_segments_not_found(client):
    resp = client.get("/plans/999999/segments")
    assert resp.status_code == 404


def test_segment_downloads_are_distinct_and_confined_to_selected_geometry(client, monkeypatch):
    """A segment-labelled download must never return the full mission export."""
    monkeypatch.setattr(get_config(), "battery_range_m", 1_000, raising=False)
    area = _make_target_area(client, name="Segment Download Area")
    plan = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    ).json()

    segments = client.get(f"/plans/{plan['id']}/segments").json()
    assert len(segments) >= 2

    full_kml = client.get(f"/plans/{plan['id']}/kml")
    first_kml = client.get(f"/plans/{plan['id']}/segments/0/kml")
    second_kml = client.get(f"/plans/{plan['id']}/segments/1/kml")
    full_gpx = client.get(f"/plans/{plan['id']}/gpx")
    first_gpx = client.get(f"/plans/{plan['id']}/segments/0/gpx")
    second_gpx = client.get(f"/plans/{plan['id']}/segments/1/gpx")

    for response, filename in (
        (first_kml, f"plan_{plan['id']}_seg_0.kml"),
        (second_kml, f"plan_{plan['id']}_seg_1.kml"),
        (first_gpx, f"plan_{plan['id']}_seg_0.gpx"),
        (second_gpx, f"plan_{plan['id']}_seg_1.gpx"),
    ):
        assert response.status_code == 200
        assert filename in response.headers["content-disposition"]

    assert first_kml.content != second_kml.content
    assert first_kml.content != full_kml.content
    assert second_kml.content != full_kml.content
    assert first_gpx.content != second_gpx.content
    assert first_gpx.content != full_gpx.content
    assert second_gpx.content != full_gpx.content


def test_segment_download_rejects_an_index_outside_the_plan(client, monkeypatch):
    monkeypatch.setattr(get_config(), "battery_range_m", 1_000, raising=False)
    area = _make_target_area(client, name="Invalid Segment Download Area")
    plan = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    ).json()

    response = client.get(f"/plans/{plan['id']}/segments/99999/kml")

    assert 400 <= response.status_code < 500


# ---------------------------------------------------------------------------
# Gap re-fly
# ---------------------------------------------------------------------------


def test_generate_from_gaps_no_coverage_run(client):
    resp = client.post(
        "/plans/generate-from-gaps",
        json={
            "coverage_run_id": 999999,
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    )
    assert resp.status_code == 404


def test_plan_exports_land_in_the_configured_exports_dir(client, tmp_path, monkeypatch):
    """Plan KML/GPX must honour exports_dir, not a package-relative constant.

    They were written to backend/exports/, outside the configured directory, so
    /storage/summary never counted them, the disk-lifecycle policy never cleaned
    them, and artifact backup never copied them. #195 fixed exactly this for
    WebODM exports; the plans router was missed.
    """
    from backend.routers import plans as plans_router

    configured = tmp_path / "configured_exports"
    cfg = get_config()
    monkeypatch.setattr(cfg, "exports_dir", str(configured), raising=False)

    resolved = plans_router._exports_dir()

    assert resolved == configured
    assert resolved.exists()
    package_relative = Path(plans_router.__file__).parent.parent / "exports"
    assert resolved != package_relative


def test_listing_segments_writes_no_files(client, tmp_path, monkeypatch):
    area = _make_target_area(client, name="No side effects")
    plan = client.post(
        "/plans/generate",
        json={
            "target_area_id": area["id"],
            "altitude_ft": 200,
            "side_overlap_pct": 0.7,
            "forward_overlap_pct": 0.8,
        },
    ).json()
    monkeypatch.setattr("backend.routers.plans._exports_dir", lambda: tmp_path)
    segments = client.get(f"/plans/{plan['id']}/segments").json()
    assert list(tmp_path.iterdir()) == []
    # The Plan tab shows its download buttons only when these are set.
    assert all(seg["kml_path"] and seg["gpx_path"] for seg in segments)
    assert client.get(f"/plans/{plan['id']}/segments/0/kml").status_code == 200


# ---------------------------------------------------------------------------
# Terrain following and per-gap coverage (#1011)
# ---------------------------------------------------------------------------

_PARAMS = {"altitude_ft": 200, "side_overlap_pct": 0.7, "forward_overlap_pct": 0.8}
_AGL_M = 200 * 0.3048


class _Ridge(TerrainService):
    """100 m ground with a 50 m ridge across the middle of every lane; optionally a hole."""

    def __init__(self, hole_above_lat: float | None = None):
        self.hole_above_lat = hole_above_lat

    def elevation(self, lat, lon):
        if self.hole_above_lat is not None and lat > self.hole_above_lat:
            return ElevationResult(elevation_m=0.0, source="dem", out_of_bounds=True)
        return ElevationResult(elevation_m=_ground(lat), source="dem")

    def elevation_batch(self, points):
        return [self.elevation(lat, lon) for lat, lon in points]


def _ground(lat: float) -> float:
    return 150.0 if 0.004 < lat < 0.006 else 100.0


def _use_terrain(monkeypatch, service):
    monkeypatch.setattr(mission_planner, "get_terrain_service", lambda: service)


def _plan_request(client, from_gaps: bool, geometry, **extra):
    geo = json.dumps(mapping(geometry))
    body = {**_PARAMS, **extra}
    if from_gaps:
        run = _make_coverage_run()
        run.gap_geojson = geo
        app.state.test_db_session.commit()
        return client.post("/plans/generate-from-gaps", json={**body, "coverage_run_id": run.id})
    target = client.post("/target-areas/", json={"name": "T", "geom_geojson": geo})
    return client.post("/plans/generate", json={**body, "target_area_id": target.json()["id"]})


def _export_points(client, url: str) -> list[tuple[float, float]]:
    """(lat, altitude) of every exported vertex, checking the KML and GPX agree."""
    kml = client.get(f"{url}/kml").text
    assert kml.count("<altitudeMode>absolute</altitudeMode>") == kml.count("<LineString>")
    gpx = client.get(f"{url}/gpx").content
    points = [
        (float(pt.attrib["lat"]), float(pt.findtext("{*}ele")))
        for pt in ET.fromstring(gpx).iterfind(".//{*}trkpt")
    ]
    for _, altitude in points:
        assert f",{altitude} " in kml or f",{altitude}<" in kml
    return points


@pytest.mark.parametrize("from_gaps", [False, True])
def test_terrain_follow_exports_absolute_altitudes_that_clear_a_mid_lane_ridge(
    client, from_gaps, monkeypatch
):
    monkeypatch.setattr(get_config(), "battery_range_m", 1500)
    _use_terrain(monkeypatch, _Ridge())
    resp = _plan_request(client, from_gaps, box(0, 0, 0.001, 0.01), terrain_follow=True)

    assert resp.status_code == 200
    plan = resp.json()
    assert plan["terrain_follow"] is True
    url = f"/plans/{plan['id']}"
    segments = client.get(f"{url}/segments").json()
    assert len(segments) > 1
    for export in [url, *(f"{url}/segments/{s['index']}" for s in segments)]:
        points = _export_points(client, export)
        assert any(altitude == pytest.approx(150 + _AGL_M, abs=0.01) for _, altitude in points)
        for lat, altitude in points:
            assert altitude == pytest.approx(_ground(lat) + _AGL_M, abs=0.01)
        steps = [abs(b[0] - a[0]) * 111_320 for a, b in pairwise(points)]
        assert max(steps) <= 10.01


@pytest.mark.parametrize("from_gaps", [False, True])
@pytest.mark.parametrize("service", [NoopTerrainService(), _Ridge(hole_above_lat=0.008)])
def test_terrain_follow_refuses_missing_or_partial_terrain(
    client, from_gaps, service, monkeypatch
):
    _use_terrain(monkeypatch, service)
    before = app.state.test_db_session.query(MissionPlan).count()

    resp = _plan_request(client, from_gaps, box(0, 0, 0.001, 0.01), terrain_follow=True)

    assert resp.status_code == 422
    assert "elevation" in resp.json()["detail"]
    assert app.state.test_db_session.query(MissionPlan).count() == before


@pytest.mark.parametrize("extra", [{}, {"terrain_follow": False}])
def test_without_terrain_follow_the_output_is_unchanged(client, extra, monkeypatch):
    """Golden copy of the lanes, KML and GPX as written before terrain_follow existed."""
    _use_terrain(monkeypatch, _Ridge())
    plan = _plan_request(client, False, box(0, 0, 0.0005, 0.001), **extra).json()

    assert plan["terrain_follow"] is False
    x0, x1 = "0.00014792121058880613", "0.0004437636317664184"
    assert plan["lanes_geojson"] == (
        '{"type": "GeometryCollection", "geometries": [{"type": "LineString", "coordinates": '
        f'[[{x0}, 0.0], [{x0}, 0.001]]}}, {{"type": "LineString", "coordinates": '
        f'[[{x1}, 0.001], [{x1}, 0.0]]}}], "outside_transits": [], '
        '"meters_per_deg_lon": 111319.99999576125}'
    )
    assert client.get(f"/plans/{plan['id']}/kml").text == (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<kml xmlns="http://www.opengis.net/kml/2.2">\n'
        f"<Document><Placemark><LineString><coordinates>{x0},0.0,0 {x0},0.001,0 "
        f"{x1},0.001,0 {x1},0.0,0</coordinates></LineString></Placemark>\n</Document>\n</kml>"
    )
    assert client.get(f"/plans/{plan['id']}/gpx").text == (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<gpx version="1.1" creator="Telemetry Frame Mapper" '
        'xmlns="http://www.topografix.com/GPX/1/1">\n'
        f'<trk><trkseg><trkpt lat="0.0" lon="{x0}"></trkpt>\n'
        f'<trkpt lat="0.001" lon="{x0}"></trkpt>\n'
        f'<trkpt lat="0.001" lon="{x1}"></trkpt>\n'
        f'<trkpt lat="0.0" lon="{x1}"></trkpt>\n'
        "</trkseg></trk>\n</gpx>"
    )


def test_gap_plan_reports_each_gap_area_and_covered_fraction(client):
    # A rectangle wholly under one swath, and a triangle whose slanted side the lane
    # ends cannot follow, so part of it stays uncovered.
    gaps = MultiPolygon([
        box(0, 0, 0.0002, 0.001),
        Polygon([(0.01, 0), (0.012, 0), (0.01, 0.002)]),
    ])
    resp = _plan_request(client, True, gaps)

    assert resp.status_code == 200
    rectangle, triangle = resp.json()["gaps"]
    assert (rectangle["gap_index"], triangle["gap_index"]) == (0, 1)
    # 0.0002 by 0.001 degrees at the equator is about 22.3 m by 110.6 m.
    assert rectangle["area_m2"] == pytest.approx(2462, rel=0.01)
    assert triangle["area_m2"] == pytest.approx(24620, rel=0.01)
    assert rectangle["covered_fraction"] == pytest.approx(1.0, abs=0.001)
    assert 0.9 < triangle["covered_fraction"] <= 1.0
    assert rectangle["center"] == pytest.approx([0.0001, 0.0005], abs=1e-6)


def test_gap_coverage_counts_only_the_swaths_of_the_lanes_given():
    """One north-south lane along the western edge of a 100 m wide gap covers only the
    half swath that falls inside it: 200 ft gives a swath about 109.8 m wide."""
    gap = json.dumps(mapping(box(0, 0, 0.0009, 0.001)))
    lane = {"type": "LineString", "coordinates": [[0, 0], [0, 0.001]]}
    lanes = json.dumps({"type": "GeometryCollection", "geometries": [lane]})

    [result] = mission_planner.gap_coverage(gap, lanes, 200)

    half_swath_m = 200 * 0.3048 * math.tan(math.radians(42))
    assert result["covered_fraction"] == pytest.approx(half_swath_m / (0.0009 * 111_319), rel=0.01)
