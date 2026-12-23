"""The edge distance keeps every unflagged part of a route away from the drawn edge.

Distances are measured here in an azimuthal projection centred on the area, not with the
planner's own scaling, and against the area as drawn.
"""

from __future__ import annotations

import json
import math
import random
from itertools import pairwise

import pyproj
import pytest
from shapely import affinity, segmentize
from shapely.geometry import LineString, MultiPolygon, Polygon, box, mapping, shape
from shapely.ops import transform

from backend.db.models import CoverageRun, TargetArea
from backend.main import app
from backend.services import mission_planner
from backend.services.mission_planner import (
    generate_lawnmower,
    generate_lawnmower_from_gaps,
    segment_plan,
    validate_plan,
    write_gpx,
    write_kml,
)
from backend.services.terrain import ElevationResult, TerrainService

# Shapes in metres, about 400 m across.
_L = Polygon([(0, 0), (400, 0), (400, 150), (150, 150), (150, 400), (0, 400)])
_U = Polygon([
    (0, 0), (400, 0), (400, 130), (130, 130), (130, 270), (400, 270), (400, 400), (0, 400),
])
_HOLED = box(0, 0, 400, 400).difference(box(150, 140, 260, 250))
_ROUND_HOLE = box(0, 0, 400, 400).difference(Polygon([(200, 150), (250, 200), (200, 250)]))
# Two fields joined by a 30 m wide neck.
_DUMBBELL = Polygon([
    (0, 0), (150, 0), (150, 85), (250, 85), (250, 0), (400, 0), (400, 200), (250, 200),
    (250, 115), (150, 115), (150, 200), (0, 200),
])


def _place(metric, lat: float, lon: float = 10.0):
    """*metric*, a shape in metres, as longitude and latitude around (lat, lon)."""
    back = pyproj.Transformer.from_crs(_local_crs(lat, lon), "EPSG:4326", always_xy=True)
    return transform(back.transform, affinity.translate(metric, -200, -200))


def _local_crs(lat: float, lon: float) -> str:
    return f"+proj=aeqd +lat_0={lat} +lon_0={lon} +datum=WGS84 +units=m"


def _legs(lanes_geojson: str, key: str = "coordinates") -> list[LineString]:
    """Every flown segment except the flagged crossings."""
    geo = json.loads(lanes_geojson)
    lanes = geo["geometries"]
    legs = []
    for i, lane in enumerate(lanes):
        points = [*lane[key], *lane.get("join", [])]
        if i + 1 < len(lanes) and i not in geo["outside_transits"]:
            points.append(lanes[i + 1]["coordinates"][0])
        legs += [LineString([a[:2], b[:2]]) for a, b in pairwise(points)]
    return legs


def _clearance_m(area, legs) -> float:
    """Smallest ground distance from *legs* to the drawn edge, or -1 if a leg is outside."""
    centre = area.centroid
    to_metres = pyproj.Transformer.from_crs(
        "EPSG:4326", _local_crs(centre.y, centre.x), always_xy=True
    ).transform
    # Densify first: a straight line in degrees is slightly curved on the ground.
    drawn = transform(to_metres, segmentize(area, 1e-4))
    flown = [transform(to_metres, segmentize(leg, 1e-4)) for leg in legs]
    if not all(drawn.covers(leg) for leg in flown):
        return -1.0
    return min(drawn.boundary.distance(leg) for leg in flown)


def _plan(area, distance, **extra):
    return generate_lawnmower(json.dumps(mapping(area)), 100, 0.7, 0.8,
                              edge_distance_m=distance, **extra)


@pytest.mark.parametrize("lat", [0.0, 45.0, -38.0, 70.0, 82.0])
@pytest.mark.parametrize(
    "metric", [_L, _U, _HOLED, _ROUND_HOLE, _DUMBBELL],
    ids=["L", "U", "square-hole", "triangle-hole", "dumbbell"],
)
def test_every_unflagged_leg_keeps_the_distance(metric, lat):
    # Lanes always run north to south, so turning the shape turns the lanes within it.
    bent = 0
    for turn in (0, 17, 45, 90, 200):
        area = _place(affinity.rotate(metric, turn, origin=(200, 200)), lat)
        for distance in (0.5, 5, 12, 25, 50):
            plan = _plan(area, distance)
            clearance = _clearance_m(area, _legs(plan["lanes_geojson"]))
            assert distance - 0.001 <= clearance <= distance * 1.05 + 0.5, (turn, distance)
            bent += any(
                len(g["coordinates"]) > 2 for g in json.loads(plan["lanes_geojson"])["geometries"]
            )
    assert metric is _DUMBBELL or bent  # the routes around corners and holes were exercised


def _irregular(rng, radius: float) -> Polygon:
    """A random star-shaped outline around (200, 200) with no special angles."""
    count = rng.randint(5, 9)
    return Polygon([
        (200 + r * math.cos(turn), 200 + r * math.sin(turn))
        for turn, r in (
            ((i + rng.uniform(0, 0.8)) * math.tau / count, radius * rng.uniform(0.45, 1))
            for i in range(count)
        )
    ])


@pytest.mark.parametrize("holed", [False, True])
def test_irregular_areas_keep_the_distance_and_are_not_refused(holed):
    rng = random.Random(1102)
    planned = 0
    for i in range(60):
        metric = _irregular(rng, 300)
        if holed:
            metric = metric.difference(_irregular(rng, 70))
        area = _place(metric, rng.uniform(-65, 65))
        for distance in (3, 10, 20):
            try:
                plan = _plan(area, distance)
            except ValueError as exc:
                assert "leaves no area to fly" in str(exc), (i, distance)
                continue
            assert _clearance_m(area, _legs(plan["lanes_geojson"])) >= distance - 0.001, (
                i, distance)
            planned += 1
    assert planned > 150


def test_a_large_high_latitude_area_keeps_the_distance():
    area = _place(affinity.scale(_L, 25, 25, origin=(200, 200)), 68.0)
    plan = generate_lawnmower(json.dumps(mapping(area)), 400, 0.2, 0.8, edge_distance_m=60)
    assert _clearance_m(area, _legs(plan["lanes_geojson"])) >= 60 - 0.05


def test_segments_and_terrain_samples_keep_the_distance():
    class Flat(TerrainService):
        def elevation(self, lat, lon):
            return ElevationResult(elevation_m=100.0, source="dem")

        def elevation_batch(self, points):
            return [self.elevation(*p) for p in points]

    area = _place(affinity.rotate(_HOLED, 17), 45.0)
    plan = _plan(area, 20, terrain_follow=True, terrain_service=Flat())
    geo = plan["lanes_geojson"]
    assert any(lane["join"] for lane in json.loads(geo)["geometries"])
    assert _clearance_m(area, _legs(geo, "track")) >= 20 - 0.001
    segments = segment_plan(geo, plan["total_distance_m"], battery_range_m=1500)
    assert len(segments) > 1
    for segment in segments:
        assert json.loads(segment.lanes_geojson)["edge_distance_m"] == 20
        assert _clearance_m(area, _legs(segment.lanes_geojson, "track")) >= 20 - 0.001


@pytest.mark.parametrize("metric", [_L, _U, _HOLED])
def test_zero_is_the_same_plan_as_leaving_it_out(metric, monkeypatch):
    area = json.dumps(mapping(_place(metric, 45.0)))
    without = generate_lawnmower(area, 100, 0.7, 0.8)
    monkeypatch.setattr(mission_planner, "_flyable_area", None)  # must not even be called
    assert generate_lawnmower(area, 100, 0.7, 0.8, edge_distance_m=0) == without
    assert set(json.loads(without["lanes_geojson"])) == {
        "type", "geometries", "outside_transits", "meters_per_deg_lon",
    }


@pytest.mark.parametrize("distance", [100, 5000, 1e12, 1e300])
def test_a_distance_that_leaves_nothing_is_an_error(distance):
    with pytest.raises(ValueError, match="edge distance.*leaves no area to fly"):
        _plan(_place(_L, 45.0), distance)


@pytest.mark.parametrize("distance", [-1, -0.001, math.nan, math.inf, -math.inf])
def test_the_planner_rejects_impossible_distances(distance):
    with pytest.raises(ValueError, match="edge_distance_m"):
        _plan(_place(_L, 45.0), distance)


def test_a_route_that_misses_the_distance_is_refused(monkeypatch):
    """The finished route is checked, so a fault in the inset cannot reach a drone."""
    monkeypatch.setattr(
        mission_planner, "_flyable_area", lambda area, edge, distance: ([area], [], False)
    )
    with pytest.raises(ValueError, match="closer to the edge"):
        _plan(_place(_L, 45.0), 10)


def test_a_split_area_is_planned_in_pieces_and_its_crossing_is_flagged(tmp_path):
    area = _place(_DUMBBELL, 45.0)
    assert _plan(area, 5)["outside_transits"] == []
    plan = _plan(area, 20)
    geo = plan["lanes_geojson"]
    [crossing] = plan["outside_transits"]
    lons = [g["coordinates"][0][0] for g in json.loads(geo)["geometries"]]
    assert min(lons) < area.centroid.x < max(lons)
    lane = f"from lane {crossing + 1} to lane {crossing + 2}"
    label = f"Transit outside the survey area or its 20 m edge distance {lane}"
    assert label in write_kml(1, geo, tmp_path).read_text()
    assert label in write_gpx(1, geo, tmp_path).read_text()
    warnings = validate_plan(geo, 100, 0.7, 0.8).warnings
    assert label in warnings
    assert any("splits" in w for w in warnings)


def test_a_side_shared_by_two_parts_is_not_an_edge():
    halves = MultiPolygon([_place(box(0, 0, 200, 400), 45.0), _place(box(200, 0, 400, 400), 45.0)])
    whole = _place(box(0, 0, 400, 400), 45.0)
    plan = _plan(halves, 20)
    assert plan["outside_transits"] == []
    assert _clearance_m(whole, _legs(plan["lanes_geojson"])) >= 20 - 0.001


def test_parts_that_vanish_are_reported():
    small = _place(box(500, 0, 530, 30), 45.0)
    plan = _plan(MultiPolygon([_place(_L, 45.0), small]), 20)
    [warning] = [w for w in validate_plan(plan["lanes_geojson"], 100, 0.7, 0.8).warnings
                 if "no lanes" in w]
    assert "1 separate part" in warning
    assert f"{small.centroid.y:.5f}, {small.centroid.x:.5f}" in warning


def test_gaps_keep_their_distance_from_the_drawn_area_not_from_the_gap():
    drawn = _place(_HOLED, 45.0)
    # A narrow gap in the middle, one that reaches the drawn edge, and one along the edge.
    gaps = [_place(box(100, 100, 110, 300), 45.0), _place(box(300, 0, 340, 200), 45.0),
            _place(box(0, 50, 8, 120), 45.0)]
    gap_geojson = json.dumps(mapping(MultiPolygon(gaps)))
    plan = generate_lawnmower_from_gaps(
        gap_geojson, 100, 0.7, 0.8, edge_distance_m=15, edge_geojson=json.dumps(mapping(drawn)),
    )
    geo = plan["lanes_geojson"]
    assert _clearance_m(drawn, _legs(geo)) >= 15 - 0.001
    covered = [g["covered_fraction"]
               for g in mission_planner.gap_coverage(gap_geojson, geo, 100)]
    assert covered[0] > 0.99
    assert 0.8 < covered[1] < 0.99
    assert covered[2] == 0
    assert any("no lanes" in w for w in validate_plan(geo, 100, 0.7, 0.8).warnings)

    # With no drawn area to measure from, the gaps' own edges are the edge.
    alone = generate_lawnmower_from_gaps(gap_geojson, 100, 0.7, 0.8, edge_distance_m=15)
    legs = _legs(alone["lanes_geojson"])
    assert _clearance_m(gaps[1], legs) >= 15 - 0.001


def _request(client, from_gaps: bool, raw_distance: str | None, metric=_L):
    db = app.state.test_db_session
    area = TargetArea(name="Edge", geom_geojson=json.dumps(mapping(_place(metric, 45.0))))
    db.add(area)
    db.commit()
    body = {"altitude_ft": 100, "side_overlap_pct": 0.7, "forward_overlap_pct": 0.8}
    if from_gaps:
        run = CoverageRun(target_area_id=area.id, gap_geojson=area.geom_geojson)
        db.add(run)
        db.commit()
        body["coverage_run_id"] = run.id
    else:
        body["target_area_id"] = area.id
    text = json.dumps(body)
    if raw_distance is not None:
        text = text[:-1] + f', "edge_distance_m": {raw_distance}}}'
    url = "/plans/generate-from-gaps" if from_gaps else "/plans/generate"
    response = client.post(url, content=text, headers={"content-type": "application/json"})
    return area, response


@pytest.mark.parametrize("from_gaps", [False, True])
def test_the_api_saves_and_returns_the_distance(client, from_gaps):
    area, response = _request(client, from_gaps, "12.5", _DUMBBELL)
    assert response.status_code == 200
    plan = response.json()
    assert plan["edge_distance_m"] == 12.5
    assert plan["edge_warnings"] == []
    drawn = shape(json.loads(area.geom_geojson))
    assert _clearance_m(drawn, _legs(plan["lanes_geojson"])) >= 12.499

    split = _request(client, from_gaps, "20", _DUMBBELL)[1].json()
    assert "splits" in split["edge_warnings"][0]

    default = _request(client, from_gaps, None)[1].json()  # also what older plans look like
    assert default["edge_distance_m"] == 0
    assert default["edge_warnings"] == []
    assert "edge_distance_m" not in default["lanes_geojson"]


@pytest.mark.parametrize("from_gaps", [False, True])
@pytest.mark.parametrize("value", ["-1", "NaN", "Infinity", "1e999", "null", '"far"'])
def test_the_api_rejects_impossible_distances(client, from_gaps, value):
    assert _request(client, from_gaps, value)[1].status_code == 422


@pytest.mark.parametrize("from_gaps", [False, True])
def test_the_api_says_when_the_distance_is_too_large(client, from_gaps):
    response = _request(client, from_gaps, "100")[1]
    assert response.status_code == 422
    assert "100 m leaves no area to fly" in response.json()["detail"]
