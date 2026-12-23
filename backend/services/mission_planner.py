from __future__ import annotations

import heapq
import json
import logging
import math
from collections import Counter
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path

import numpy as np
import pyproj
import shapely
from shapely.geometry import LineString, MultiPolygon, mapping, shape
from shapely.ops import transform, unary_union

from .geometry import utm_crs_for
from .terrain import TerrainService, get_terrain_service
from .usd_export import _atomic_write_text

logger = logging.getLogger(__name__)

_MAX_LANES = 10_000
# Clipped lane pieces shorter than this (~0.1 mm) are floating-point noise from a sweep
# grazing a vertex, not something to fly.
_MIN_LANE_DEG = 1e-9
# ponytail: fixed 10 m sampling of the flown line; make it follow the DEM resolution if a
# finer terrain model ever needs it.
_TERRAIN_STEP_M = 10.0
_MAX_TERRAIN_SAMPLES = 500_000


def _usable_elevations(results: list) -> list[float]:
    """Elevations that came from real terrain data (in-bounds, non-no-op)."""
    return [r.elevation_m for r in results if not r.out_of_bounds and r.source != "noop"]


def generate_lawnmower(
    target_geojson: str,
    altitude_ft: float,
    side_overlap: float,
    forward_overlap: float,
    fov_h_deg: float = 84.0,
    fov_v_deg: float = 64.0,
    terrain_follow: bool = False,
    terrain_service: TerrainService | None = None,
    edge_distance_m: float = 0.0,
    edge_geojson: str | None = None,
) -> dict:
    """Returns lanes_geojson, lane_count, total_distance_m, waypoint_spacing_m.

    Each LineString starts with the two survey endpoints and may include bends
    on the way to the next lane. Outside transits are indexed by departure lane
    (zero-based). *side_overlap* and *forward_overlap* are fractions in [0, 1).

    When *terrain_follow* is True, every coordinate gets a 3rd value: metres above
    sea level, ``requested_agl_m + ground_elevation_m``.  Each geometry also gets
    ``track`` (its flown line sampled about every 10 m, which the writers export) and
    ``join`` (the samples on the way to the next lane), so ground between the lane
    ends is followed too.

    OOB / missing DEM points fall back to the requested AGL (ground elevation = 0),
    so a caller must refuse the plan when ``terrain_missing_points`` is non-zero.
    ``terrain_degraded`` is True when *no* point got usable terrain data.

    *edge_distance_m* keeps the route that many metres on the ground from the edge of the
    area, holes included. The edge is *edge_geojson* when given (a re-fly plan passes the
    drawn area around its gaps), otherwise the target's own. Only the crossings listed in
    ``outside_transits`` may come closer.
    """
    if not 0.0 <= side_overlap < 1.0:
        raise ValueError(f"side_overlap must be in [0, 1), got {side_overlap}")
    if not 0.0 <= forward_overlap < 1.0:
        raise ValueError(f"forward_overlap must be in [0, 1), got {forward_overlap}")
    if not (math.isfinite(edge_distance_m) and edge_distance_m >= 0):
        raise ValueError(f"edge_distance_m must be zero or more, got {edge_distance_m}")

    poly = shape(json.loads(target_geojson))
    centroid = poly.centroid

    altitude_m = altitude_ft * 0.3048
    gw = 2 * altitude_m * math.tan(math.radians(fov_h_deg / 2))
    gh = 2 * altitude_m * math.tan(math.radians(fov_v_deg / 2))
    lane_spacing = gw * (1 - side_overlap)
    if lane_spacing <= 0:
        lane_spacing = gw * 0.3  # fallback for degenerate overlap values
    waypoint_spacing_m = gh * (1 - forward_overlap)
    if waypoint_spacing_m <= 0:
        waypoint_spacing_m = gh * 0.2  # fallback for degenerate overlap values

    # Convert lane_spacing from meters to degrees along the longitude axis.
    # meters-per-degree-longitude = 111_320 * cos(latitude), so the step in
    # degrees depends on the centroid latitude of the target polygon.
    lat_rad = math.radians(centroid.y)
    meters_per_deg_lon = 111_320 * math.cos(lat_rad)
    # Guard at the poles (tiny value would produce very large step).
    if meters_per_deg_lon < 1_000:
        meters_per_deg_lon = 1_000
    lane_spacing_deg = lane_spacing / meters_per_deg_lon
    if not math.isfinite(lane_spacing_deg) or lane_spacing_deg <= 0:
        raise ValueError("Altitude and overlap produce a non-positive lane spacing")

    meters_per_deg_lat = 111_320  # approximately constant per degree latitude
    edge_info = {}
    flyable = poly
    if edge_distance_m:
        edge = _dissolved(shape(json.loads(edge_geojson)) if edge_geojson else poly)
        parts, skipped, split = _flyable_area(poly, edge, edge_distance_m)
        flyable = MultiPolygon(parts)
        edge_info = {
            "edge_distance_m": edge_distance_m, "skipped_parts": skipped, "edge_split": split,
        }
    lanes = _clipped_lanes(flyable, lane_spacing_deg, meters_per_deg_lon, meters_per_deg_lat)

    outside = _route_transits(flyable, lanes, meters_per_deg_lon)
    if edge_distance_m:
        _check_edge_distance(lanes, outside, edge, edge_distance_m)
    total_dist = _path_distance_m([pt for lane in lanes for pt in lane], meters_per_deg_lon)

    # ---- terrain-following altitude enrichment ---------------------------
    terrain_degraded = False
    missing = 0
    geometries = [{"type": "LineString", "coordinates": ln} for ln in lanes]
    if terrain_follow:
        svc = terrain_service or get_terrain_service()
        geometries, missing, terrain_degraded = _follow_terrain(
            lanes, altitude_m, svc, meters_per_deg_lon
        )
        if terrain_degraded:
            logger.warning(
                "Terrain following was requested but no usable terrain data was returned "
                "for this area; waypoint altitudes are plain AGL above the takeoff point."
            )

    lanes_geojson = json.dumps({
        "type": "GeometryCollection",
        "geometries": geometries,
        "outside_transits": outside,
        "meters_per_deg_lon": meters_per_deg_lon,
        **edge_info,
    })
    return {
        "lanes_geojson": lanes_geojson,
        "outside_transits": outside,
        "lane_count": len(lanes),
        "total_distance_m": round(total_dist, 1),
        "waypoint_spacing_m": round(waypoint_spacing_m, 2),
        "terrain_degraded": terrain_degraded,
        "terrain_missing_points": missing,
    }


def _as_valid(geom):
    """*geom*, repaired if its rings self-intersect so GEOS overlay operations cannot raise."""
    return geom if geom.is_valid else shapely.make_valid(geom)


def _parts_of_type(geom, geom_type: str) -> list:
    """The non-empty *geom_type* members of *geom*, descending into collections."""
    if geom.is_empty:
        return []
    if geom.geom_type == geom_type:
        return [geom]
    return [part for sub in getattr(geom, "geoms", ()) for part in _parts_of_type(sub, geom_type)]


def _dissolved(area):
    """The polygons of *area*, repaired and merged so that only true edges remain."""
    return unary_union(_parts_of_type(_as_valid(area), "Polygon"))


def _least_metres_per_degree(area) -> np.ndarray:
    """The fewest metres on the ground in one degree of ``(longitude, latitude)`` in *area*.

    Scaling by these keeps lines straight and never overstates a distance, so a distance
    kept in the scaled plane is kept on the ground. (UTM would understate it by up to 0.1%
    and bend long edges.) WGS84 radii: a degree of longitude is shortest nearest a pole and
    a degree of latitude is shortest nearest the equator.
    """
    _, south, _, north = area.bounds
    polar = math.radians(max(abs(south), abs(north)))
    equatorial = 0.0 if south <= 0 <= north else math.radians(min(abs(south), abs(north)))
    radius, e2 = 6_378_137.0, 0.00669437999014
    lon = radius * math.cos(polar) / math.sqrt(1 - e2 * math.sin(polar) ** 2)
    lat = radius * (1 - e2) / (1 - e2 * math.sin(equatorial) ** 2) ** 1.5
    return np.radians([lon, lat])


def _flyable_area(area, edge, distance_m: float) -> tuple[list, list, bool]:
    """The parts of *area* at least *distance_m* metres inside the edge of *edge*.

    Also returns the ``[lon, lat]`` middle of each separate part of *area* that has nothing
    left, and whether the distance cut any part into pieces.
    """
    scale = _least_metres_per_degree(edge)
    # GEOS draws each arc as chords, which cut inside it. It rounds the number of chords to
    # the nearest whole one, so a chord can span up to 1.5 steps of 90 / quad_segs degrees.
    # Widen the arc until the middle of the longest chord still clears the distance.
    quad_segs = 8
    widened = distance_m / math.cos(1.5 * math.pi / 4 / quad_segs)
    inset = shapely.transform(edge, lambda c: c * scale).buffer(-widened, quad_segs=quad_segs)
    inset = _as_valid(shapely.transform(inset, lambda c: c / scale))

    flyable, skipped, split = [], [], False
    for part in _parts_of_type(_dissolved(area), "Polygon"):
        pieces = _parts_of_type(part.intersection(inset), "Polygon")
        if not pieces:
            skipped.append([part.centroid.x, part.centroid.y])
        split = split or len(pieces) > 1
        flyable += pieces
    if not flyable:
        raise ValueError(
            f"No plan was made: an edge distance of {distance_m:g} m leaves no area to fly. "
            "Use a smaller distance or a larger area."
        )
    return flyable, skipped, split


def _check_edge_distance(lanes: list, outside: list[int], edge, distance_m: float) -> None:
    """Refuse a finished route with an unflagged leg closer than *distance_m* to the edge."""
    points = [point for lane in lanes for point in lane]
    legs = np.array(list(pairwise(points)))
    last_points = np.cumsum([len(lane) for lane in lanes]) - 1
    legs = np.delete(legs, last_points[outside], axis=0)
    scale = _least_metres_per_degree(edge)
    boundary = shapely.transform(edge, lambda c: c * scale).boundary
    shapely.prepare(boundary)
    # A millimetre of tolerance for roundoff.
    if shapely.dwithin(boundary, shapely.linestrings(legs * scale), distance_m - 0.001).any():
        raise ValueError(
            f"No plan was made: the route would come closer to the edge than {distance_m:g} m. "
            "Try a slightly different distance."
        )


def _clipped_lanes(
    area,
    lane_spacing_deg: float,
    meters_per_deg_lon: float,
    meters_per_deg_lat: float,
) -> list[list[list[float]]]:
    """North-south lawnmower lanes clipped to *area*, in flying order.

    Each polygon of *area* gets its own sweeps, one lane spacing apart and starting half
    a spacing in from its western edge. A polygon narrower than one spacing gets a single
    sweep down its middle, so a thin strip (typically a coverage gap between two flown
    lanes) is never skipped. Every sweep is intersected with its polygon, so no lane
    leaves the drawn area; a concave polygon or a hole splits a sweep into several lanes,
    which ``_sweep_cells`` and ``_route_cells`` put in a serpentine order.
    """
    polygons = _parts_of_type(_as_valid(area), "Polygon")
    if not polygons:
        raise ValueError("Target area has no polygon to plan lanes over")

    cells: list[list[tuple[float, float, float]]] = []
    sweep_count = 0
    for polygon in polygons:
        minx, miny, maxx, maxy = polygon.bounds
        xs: list[float] = []
        x = minx + min(lane_spacing_deg, maxx - minx) / 2
        while x <= maxx:
            if sweep_count >= _MAX_LANES:
                raise ValueError(f"Plan would produce too many lanes (maximum {_MAX_LANES})")
            xs.append(x)
            sweep_count += 1
            x += lane_spacing_deg
        sweeps = shapely.linestrings([[(sx, miny), (sx, maxy)] for sx in xs])
        clipped = shapely.intersection(sweeps, polygon)
        columns = [(sx, _inside_spans(piece)) for sx, piece in zip(xs, clipped, strict=True)]
        cells.extend(_sweep_cells(columns))
    return _route_cells(cells, meters_per_deg_lon, meters_per_deg_lat)


def _inside_spans(clipped) -> list[tuple[float, float]]:
    """``(south, north)`` spans of one sweep clipped to a polygon, ordered south to north.

    Pieces that touch (the sweep passed through a vertex) are merged into one; isolated
    points (the sweep grazed a corner) and sub-millimetre slivers are dropped.
    """
    spans: list[tuple[float, float]] = []
    for piece in sorted(_parts_of_type(clipped, "LineString"), key=lambda p: p.bounds[1]):
        _, south, _, north = piece.bounds
        if spans and south <= spans[-1][1]:
            spans[-1] = (spans[-1][0], max(spans[-1][1], north))
        else:
            spans.append((south, north))
    return [(south, north) for south, north in spans if north - south > _MIN_LANE_DEG]


def _sweep_cells(
    columns: list[tuple[float, list[tuple[float, float]]]],
) -> list[list[tuple[float, float, float]]]:
    """Group the spans of consecutive sweeps into cells of ``(x, south, north)`` lanes.

    A span extends the cell of the previous sweep's span it overlaps when that link is
    one-to-one. Where a concave edge or a hole splits or merges the sweeps the link is
    ambiguous, so a new cell starts. Flying cell by cell keeps the serpentine inside the
    area instead of crossing a notch on every lane.
    """
    cells: list[list[tuple[float, float, float]]] = []
    open_cells: list[tuple[int, tuple[float, float]]] = []  # (cell index, its last span)
    for x, spans in columns:
        links = [
            [k for k, (_, prev) in enumerate(open_cells) if prev[0] <= north and south <= prev[1]]
            for south, north in spans
        ]
        fan_out = Counter(k for linked in links for k in linked)
        next_open: list[tuple[int, tuple[float, float]]] = []
        for span, linked in zip(spans, links, strict=True):
            if len(linked) == 1 and fan_out[linked[0]] == 1:
                cell = open_cells[linked[0]][0]
            else:
                cells.append([])
                cell = len(cells) - 1
            cells[cell].append((x, *span))
            next_open.append((cell, span))
        open_cells = next_open
    return cells


def _route_cells(
    cells: list[list[tuple[float, float, float]]],
    meters_per_deg_lon: float,
    meters_per_deg_lat: float,
) -> list[list[list[float]]]:
    """Fly *cells* nearest-first, each as a serpentine, and return the lanes in order.

    The route starts at the south-west-most cell heading north, which for a plain
    rectangle is the historic lane order. Each later cell is entered at whichever of its
    four corners (west or east lane, south or north end) is nearest the last lane's end.
    """
    if not cells:
        return []
    # entries[c, option]: where cell c starts for option 0 (west lane, heading north),
    # 1 (west, south), 2 (east, north) or 3 (east, south).
    entries = np.array([
        [(west[0], west[1]), (west[0], west[2]), (east[0], east[1]), (east[0], east[2])]
        for west, east in ((cell[0], cell[-1]) for cell in cells)
    ])
    scale = np.array([meters_per_deg_lon, meters_per_deg_lat])
    entries_m = entries * scale
    flown = np.zeros(len(cells), dtype=bool)

    lanes: list[list[list[float]]] = []
    cell = min(range(len(cells)), key=lambda c: cells[c][0][:2])
    option = 0
    while True:
        flown[cell] = True
        heading_north = option % 2 == 0
        for x, south, north in (reversed(cells[cell]) if option >= 2 else cells[cell]):
            lanes.append([[x, south], [x, north]] if heading_north else [[x, north], [x, south]])
            heading_north = not heading_north
        if flown.all():
            return lanes
        offsets = entries_m - np.asarray(lanes[-1][1]) * scale
        distances = np.hypot(offsets[..., 0], offsets[..., 1])
        distances[flown] = np.inf
        cell, option = divmod(int(np.argmin(distances)), 4)


def _path_distance_m(points: list, meters_per_deg_lon: float) -> float:
    """Horizontal distance in the survey's local projection, including every bend."""
    return sum(
        math.hypot((b[0] - a[0]) * meters_per_deg_lon, (b[1] - a[1]) * 111_320)
        for a, b in pairwise(points)
    )


def _longitude_scale(geo: dict) -> float:
    if "meters_per_deg_lon" in geo:
        return geo["meters_per_deg_lon"]
    # Plans saved before transit routing only have the lane coordinates.
    lat = geo["geometries"][0]["coordinates"][0][1]
    return max(111_320 * math.cos(math.radians(lat)), 1_000)


def _inside_bends(area, vertices, start, end, meters_per_deg_lon: float) -> list:
    """A* over visible boundary vertices, generating edges only as needed.

    A shortest path in a polygon can only bend at a boundary vertex, including
    vertices of holes. Test the whole candidate line, never just its endpoints.
    """
    nodes = np.vstack((start, end, vertices))
    metres = (nodes - start) * [meters_per_deg_lon, 111_320]
    remaining = np.linalg.norm(metres - metres[1], axis=1)
    best = np.full(len(nodes), np.inf)
    best[0] = 0
    previous = {}
    queue = [(0.0, 0)]
    visited = set()
    while queue:
        _, current = heapq.heappop(queue)
        if current == 1:
            bends = []
            while previous[current] != 0:
                current = previous[current]
                bends.append(nodes[current].tolist())
            return bends[::-1]
        if current in visited:
            continue
        visited.add(current)
        distance = best[current] + np.linalg.norm(metres - metres[current], axis=1)
        candidates = np.flatnonzero(distance < best)
        origins = np.full_like(candidates, current)
        edges = shapely.linestrings(nodes[np.column_stack((origins, candidates))])
        for nxt in candidates[shapely.covers(area, edges)]:
            previous[nxt] = current
            best[nxt] = distance[nxt]
            heapq.heappush(queue, (distance[nxt] + remaining[nxt], nxt))

    # The component is connected. A numerical failure must not become a shortcut.
    raise ValueError("Unable to route a transit inside the survey area. Check its boundaries.")


def _route_transits(area, lanes: list, meters_per_deg_lon: float) -> list[int]:
    """Add bends to departing lanes and flag only jumps between disconnected parts."""
    if len(lanes) < 2:
        return []
    polygons = _parts_of_type(_as_valid(area), "Polygon")
    # Allow sub-millimetre roundoff where clipped sweeps touch sloping edges.
    allowed = unary_union(polygons).buffer(1e-10)
    shapely.prepare(allowed)
    joins = shapely.linestrings([[lane[1], nxt[0]] for lane, nxt in pairwise(lanes)])
    blocked = np.flatnonzero(~shapely.covers(allowed, joins))
    if not len(blocked):
        return []

    parts = shapely.get_parts(allowed)
    shapely.prepare(parts)
    index = shapely.STRtree(parts)
    corners = shapely.get_coordinates(polygons)
    vertices = {}
    outside = []
    for i in blocked.tolist():
        start, end = lanes[i][1], lanes[i + 1][0]
        matches = index.query(shapely.Point(start), predicate="intersects")
        if not len(matches):
            raise ValueError("Lane endpoint lies outside the survey area")
        part = matches[0]
        polygon = parts[part]
        if not shapely.intersects_xy(polygon, *end):
            outside.append(i)
            continue
        if part not in vertices:
            # Use the original corners, never the buffered boundary, as waypoints.
            inside = shapely.intersects_xy(polygon, corners[:, 0], corners[:, 1])
            vertices[part] = np.unique(corners[inside], axis=0)
        lanes[i].extend(_inside_bends(polygon, vertices[part], start, end, meters_per_deg_lon))
    return outside


def _sampled(a: list, b: list, meters_per_deg_lon: float) -> list:
    """Points after *a* up to and including *b*, at most ``_TERRAIN_STEP_M`` apart."""
    n = max(1, math.ceil(_path_distance_m([a, b], meters_per_deg_lon) / _TERRAIN_STEP_M))
    between = [
        [a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n] for i in range(1, n)
    ]
    return [*between, b]


def _follow_terrain(
    lanes: list,
    requested_agl_m: float,
    svc: TerrainService,
    meters_per_deg_lon: float,
) -> tuple[list[dict], int, bool]:
    """Give the lanes, and samples along everything flown, altitudes above sea level.

    Returns ``(geometries, missing, degraded)``: *missing* counts the points with no
    usable terrain (their ground elevation is taken as 0), and *degraded* is True when
    that is all of them. Usability is decided by the same predicate the RTH terrain
    check uses, so the two never disagree about the same DEM.
    """
    flown = [point for lane in lanes for point in lane]
    if _path_distance_m(flown, meters_per_deg_lon) / _TERRAIN_STEP_M > _MAX_TERRAIN_SAMPLES:
        raise ValueError("Route is too long for terrain following. Plan a smaller area.")

    geometries = []
    for i, lane in enumerate(lanes):
        track = [lane[0]]
        lane_end = 0
        for j, (a, b) in enumerate(pairwise(lane)):
            track += _sampled(a, b, meters_per_deg_lon)
            if j == 0:
                lane_end = len(track) - 1
        join = _sampled(lane[-1], lanes[i + 1][0], meters_per_deg_lon)[:-1] if (
            i + 1 < len(lanes)
        ) else []
        geometries.append({
            "type": "LineString",
            "coordinates": lane,
            "track": track,
            "lane_end": lane_end,
            "join": join,
        })

    keys = ("coordinates", "track", "join")
    points = list(dict.fromkeys(
        (lat, lon) for g in geometries for key in keys for lon, lat in g[key]
    ))
    results = svc.elevation_batch(points)
    altitude = {
        point: round(
            requested_agl_m + (0.0 if result.out_of_bounds else result.elevation_m), 2
        )
        for point, result in zip(points, results, strict=True)
    }
    for geometry in geometries:
        for key in keys:
            geometry[key] = [[lon, lat, altitude[lat, lon]] for lon, lat in geometry[key]]
    usable = len(_usable_elevations(results))
    return geometries, len(points) - usable, not usable


def _has_msl_altitudes(coords: list) -> bool:
    """True when every vertex carries the terrain-following MSL altitude as a 3rd value."""
    return bool(coords) and all(len(c) >= 3 for c in coords)


def _legacy_warning(geo: dict) -> str:
    if "outside_transits" not in geo and len(geo.get("geometries", [])) > 1:
        return "Transits in this saved plan are unverified. Regenerate the plan before flight."
    return ""


def _outside_warning(geo: dict, departure: int) -> str:
    lane = geo.get("first_lane", 0) + departure + 1
    distance = geo.get("edge_distance_m")
    limit = f" or its {distance:g} m edge distance" if distance else ""
    return f"Transit outside the survey area{limit} from lane {lane} to lane {lane + 1}"


def edge_warnings(geo: dict) -> list[str]:
    """What the edge distance cost the plan: parts with no lanes, and parts cut in pieces."""
    warnings = []
    distance = geo.get("edge_distance_m", 0)
    if skipped := geo.get("skipped_parts"):
        shown = "; ".join(f"{lat:.5f}, {lon:.5f}" for lon, lat in skipped[:5])
        more = f"; and {len(skipped) - 5} more" if len(skipped) > 5 else ""
        warnings.append(
            f"The {distance:g} m edge distance leaves {len(skipped)} separate part(s) with "
            f"no lanes, near {shown}{more}"
        )
    if geo.get("edge_split"):
        warnings.append(
            f"The {distance:g} m edge distance splits the area into separate parts; review "
            "every crossing between them"
        )
    return warnings


def _track(geometry: dict) -> list:
    """The line to export: terrain-following samples if present, else the waypoints."""
    return geometry.get("track", geometry["coordinates"])


def _kml_paths(geo: dict):
    """Draw the complete route with a separate named line for each outside leg."""
    lanes = geo.get("geometries", [])
    outside = set(geo.get("outside_transits", []))
    path = []
    for i, lane in enumerate(lanes):
        path.extend(_track(lane))
        join = lane.get("join", [])
        if i in outside:
            yield "", path
            yield _outside_warning(geo, i), [path[-1], *join, _track(lanes[i + 1])[0]]
            path = []
        else:
            path.extend(join)
    if path:
        yield _legacy_warning(geo), path


def write_kml(plan_id: int, lanes_geojson: str, exports_dir: Path, suffix: str = "") -> Path:
    """Write KML file for the given plan. Returns the file path.

    Terrain-following lanes keep each vertex's MSL altitude, written verbatim with
    ``altitudeMode`` absolute. 2-D lanes have no altitude to export and keep KML's
    default (clamped to ground) mode, never an absolute altitude of 0.
    """
    exports_dir.mkdir(parents=True, exist_ok=True)
    kml_path = exports_dir / f"plan_{plan_id}{suffix}.kml"
    geo = json.loads(lanes_geojson)
    placemarks = ""
    for warning, points in _kml_paths(geo):
        if _has_msl_altitudes(points):
            coords = " ".join(f"{c[0]},{c[1]},{c[2]}" for c in points)
            inner = f"<altitudeMode>absolute</altitudeMode><coordinates>{coords}</coordinates>"
        else:
            coords = " ".join(f"{c[0]},{c[1]},0" for c in points)
            inner = f"<coordinates>{coords}</coordinates>"
        name = f"<name>{warning}</name>" if warning else ""
        placemarks += f"<Placemark>{name}<LineString>{inner}</LineString></Placemark>\n"
    kml_content = f"""<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
<Document>{placemarks}</Document>
</kml>"""
    _atomic_write_text(kml_path, kml_content)
    return kml_path


def write_gpx(plan_id: int, lanes_geojson: str, exports_dir: Path, suffix: str = "") -> Path:
    """Write GPX file for the given plan. Returns the file path.

    Terrain-following lanes write each vertex's MSL altitude verbatim as ``<ele>``.
    """
    exports_dir.mkdir(parents=True, exist_ok=True)
    gpx_path = exports_dir / f"plan_{plan_id}{suffix}.gpx"
    geo = json.loads(lanes_geojson)
    trkseg_points = ""
    outside = set(geo.get("outside_transits", []))
    for i, geom in enumerate(geo.get("geometries", [])):
        departure = len(_track(geom)) - 1
        points = [*_track(geom), *geom.get("join", [])]
        with_ele = _has_msl_altitudes(points)
        for j, c in enumerate(points):
            ele = f"<ele>{c[2]}</ele>" if with_ele else ""
            name = ""
            if i in outside and j == departure:
                name = f"<name>{_outside_warning(geo, i)}</name>"
            trkseg_points += f'<trkpt lat="{c[1]}" lon="{c[0]}">{ele}{name}</trkpt>\n'
    warning = _legacy_warning(geo)
    description = f"<desc>{warning}</desc>" if warning else ""
    gpx_content = f"""<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Telemetry Frame Mapper" xmlns="http://www.topografix.com/GPX/1/1">
<trk>{description}<trkseg>{trkseg_points}</trkseg></trk>
</gpx>"""
    _atomic_write_text(gpx_path, gpx_content)
    return gpx_path


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


@dataclass
class ValidationResult:
    valid: bool = True
    warnings: list[str] = field(default_factory=list)
    violations: list[str] = field(default_factory=list)
    info: list[str] = field(default_factory=list)


def validate_plan(
    lanes_geojson: str,
    altitude_ft: float,
    side_overlap: float,
    forward_overlap: float,
    fov_h_deg: float = 84.0,
    fov_v_deg: float = 64.0,
    battery_range_m: float = 3000,
) -> ValidationResult:
    """Simulate lane path and flag spacing/turn/flight-time violations."""
    result = ValidationResult()

    # Lane spacing check
    altitude_m = altitude_ft * 0.3048
    gw = 2 * altitude_m * math.tan(math.radians(fov_h_deg / 2))
    lane_spacing_m = gw * (1 - side_overlap)
    if lane_spacing_m <= 0:
        result.valid = False
        result.violations.append("Lane spacing is non-positive; check overlap values")
        return result

    geo = json.loads(lanes_geojson)
    lane_count = len(geo.get("geometries", []))

    if lane_count == 0:
        result.valid = False
        result.violations.append("No lanes in plan geometry")
        return result

    if lane_count < 2:
        result.warnings.append("Single-lane plan; no adjacent-lane overlap checks possible")

    if warning := _legacy_warning(geo):
        result.warnings.append(warning)
    result.warnings.extend(edge_warnings(geo))
    for departure in geo.get("outside_transits", []):
        result.warnings.append(_outside_warning(geo, departure))

    points = [point for lane in geo["geometries"] for point in lane["coordinates"]]
    total_dist_m = _path_distance_m(points, _longitude_scale(geo))

    if total_dist_m > battery_range_m:
        remaining = total_dist_m - battery_range_m
        result.warnings.append(
            f"Total distance ({total_dist_m:.0f} m) exceeds battery range "
            f"({battery_range_m:.0f} m) by {remaining:.0f} m; consider multi-battery segmentation"
        )

    # Turn angle check: all turns are roughly 180 deg in a lawnmower so flag tight turns.
    if lane_spacing_m < 2:
        result.warnings.append(
            f"Lane spacing ({lane_spacing_m:.2f} m) may be too tight for smooth turns"
        )

    # Forward overlap waypoint density check
    gh = 2 * altitude_m * math.tan(math.radians(fov_v_deg / 2))
    waypoint_spacing_m = gh * (1 - forward_overlap)
    if waypoint_spacing_m <= 0:
        result.valid = False
        result.violations.append("Forward overlap produces zero or negative waypoint spacing")
    elif waypoint_spacing_m > 50:
        result.warnings.append(
            f"Waypoint spacing ({waypoint_spacing_m:.1f} m) is large; "
            "overlap may be too low for reliable reconstruction"
        )

    return result


# ---------------------------------------------------------------------------
# RTH / obstacle sanity check
# ---------------------------------------------------------------------------

_RTH_PATH_SAMPLES = 9
_RTH_CLEARANCE_MARGIN_M = 5.0


def _flatten_lane_points(geo: dict) -> list[tuple[float, float]]:
    """Preserve flight order including a landing point shared with a transit bend."""
    return [
        (coord[1], coord[0])
        for geom in geo.get("geometries", [])
        for coord in geom.get("coordinates", [])
    ]


def _planar_distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Approximate flat-earth distance in meters between two (lat, lon) points."""
    lat_rad = math.radians((a[0] + b[0]) / 2)
    meters_per_deg_lon = max(111_320 * math.cos(lat_rad), 1_000)
    dx = (b[1] - a[1]) * meters_per_deg_lon
    dy = (b[0] - a[0]) * 111_320
    return math.hypot(dx, dy)


def _interpolate_path(
    a: tuple[float, float], b: tuple[float, float], n: int
) -> list[tuple[float, float]]:
    """Return *n* evenly spaced (lat, lon) points from *a* to *b*, inclusive."""
    if n < 2:
        return [a, b]
    return [
        (a[0] + (b[0] - a[0]) * i / (n - 1), a[1] + (b[1] - a[1]) * i / (n - 1))
        for i in range(n)
    ]


def evaluate_rth_terrain_safety(
    lanes_geojson: str,
    altitude_ft: float,
    rth_altitude_ft: float,
    home_point: tuple[float, float] | None = None,
    terrain_service: TerrainService | None = None,
    total_distance_m: float | None = None,
    battery_range_m: float | None = None,
    mission_buffer_pct: float = 0.0,
    clearance_margin_m: float = _RTH_CLEARANCE_MARGIN_M,
) -> ValidationResult:
    """Evaluate RTH-altitude-vs-terrain and home-elevation sanity checks for a plan.

    Uses the configured terrain service (DEM) to check:

      1. Whether the configured RTH altitude clears the highest terrain sampled
         along the direct return path from the farthest waypoint back to the
         home point.
      2. Whether the home point sits below the highest terrain in the survey
         area such that the planned cruise altitude would fly below that
         terrain elsewhere in the survey.
      3. (Only when *battery_range_m* and *total_distance_m* are supplied)
         whether the plan distance plus the RTH leg back to home leaves an
         adequate battery reserve, using *mission_buffer_pct* as the safety
         margin. Skipped entirely when either datum is missing.

    *home_point* defaults to the first vertex of the plan's lanes when not
    supplied — a reasonable stand-in for "launch near the survey area" when no
    explicit home point is tracked.

    When the terrain service has no usable data for the area (no DEM
    configured, or the area falls outside DEM coverage), checks 1 and 2 are
    skipped and an informational message is added to ``result.info`` instead
    of raising a warning or violation.
    """
    result = ValidationResult()

    geo = json.loads(lanes_geojson)
    points = _flatten_lane_points(geo)
    if not points:
        result.valid = False
        result.violations.append("No lanes in plan geometry")
        return result

    home = home_point or points[0]

    # ---- Check 3: battery/RTH-reserve (independent of terrain data) --------
    if battery_range_m is not None and total_distance_m is not None:
        rth_leg_m = _planar_distance_m(points[-1], home)
        required_m = total_distance_m + rth_leg_m
        reserved_range_m = battery_range_m * (1 - mission_buffer_pct)
        if required_m > reserved_range_m:
            result.warnings.append(
                f"Plan distance plus RTH leg back to home ({required_m:.0f} m) exceeds "
                f"the battery-safe range with reserve ({reserved_range_m:.0f} m, "
                f"{mission_buffer_pct * 100:.0f}% margin); battery reserve for RTH is doubtful"
            )

    # ---- Checks 1 & 2: terrain-based -----------------------------------------
    svc = terrain_service or get_terrain_service()

    farthest = max(points, key=lambda p: _planar_distance_m(home, p))
    path_points = _interpolate_path(farthest, home, _RTH_PATH_SAMPLES)

    query_points = [home, *path_points, *dict.fromkeys(points)]
    elevations = svc.elevation_batch(query_points)

    home_result = elevations[0]
    path_results = elevations[1 : 1 + len(path_points)]
    survey_results = elevations[1 + len(path_points) :]

    home_usable = home_result.source != "noop" and not home_result.out_of_bounds
    path_usable = _usable_elevations(path_results)
    survey_usable = _usable_elevations(survey_results)

    if not home_usable or not path_usable or not survey_usable:
        result.info.append(
            "Terrain data unavailable for this area; RTH/terrain elevation checks were skipped."
        )
        return result

    home_elev_m = home_result.elevation_m
    max_path_terrain_m = max(path_usable)
    max_survey_terrain_m = max(survey_usable)

    # Check 1: RTH altitude vs. terrain relief on the direct return path.
    rth_msl_m = home_elev_m + rth_altitude_ft * 0.3048
    clearance_m = rth_msl_m - max_path_terrain_m
    if clearance_m < 0:
        result.valid = False
        result.violations.append(
            f"RTH altitude ({rth_altitude_ft:.0f} ft AGL from home) would be "
            f"{abs(clearance_m):.1f} m below the highest terrain on the return path "
            f"from the farthest waypoint; raise the RTH height to avoid a collision"
        )
    elif clearance_m < clearance_margin_m:
        result.warnings.append(
            f"RTH altitude clears the highest terrain on the return path by only "
            f"{clearance_m:.1f} m (recommended margin {clearance_margin_m:.0f} m); "
            f"consider raising the RTH height"
        )

    # Check 2: home-point elevation vs. highest terrain in the survey area. It assumes one
    # cruise altitude, which a terrain-following plan does not have.
    follows_terrain = _has_msl_altitudes(
        [c for geom in geo["geometries"] for c in geom["coordinates"]]
    )
    relief_m = max_survey_terrain_m - home_elev_m
    if relief_m > 0 and not follows_terrain:
        cruise_msl_m = home_elev_m + altitude_ft * 0.3048
        cruise_clearance_m = cruise_msl_m - max_survey_terrain_m
        if cruise_clearance_m < 0:
            result.warnings.append(
                f"Home point sits {relief_m:.1f} m below the highest terrain in the "
                f"survey area; at the planned cruise altitude ({altitude_ft:.0f} ft AGL) "
                f"the aircraft would fly below that terrain elsewhere in the survey area"
            )

    return result


# ---------------------------------------------------------------------------
# Battery estimation
# ---------------------------------------------------------------------------


def estimate_batteries(
    total_distance_m: float,
    flight_speed_ms: float = 10.0,
    battery_flight_time_s: float = 1200,
    *,
    battery_range_m: float | None = None,
) -> float:
    """Deterministic battery estimate from total distance and flight budget.

    Use the configured range when available. Standalone callers can supply
    cruise speed and flight time instead.
    """
    if total_distance_m <= 0:
        return 0.0
    if battery_range_m is None:
        battery_range_m = flight_speed_ms * battery_flight_time_s
    if not math.isfinite(battery_range_m) or battery_range_m <= 0:
        raise ValueError("Battery range must be finite and positive")
    return round(total_distance_m / battery_range_m, 2)


# ---------------------------------------------------------------------------
# Multi-battery segmentation
# ---------------------------------------------------------------------------


@dataclass
class Segment:
    index: int
    lanes_geojson: str
    from_lane: int
    to_lane: int
    distance_m: float
    landing_wpt: tuple[float, float] | None = None
    resume_wpt: tuple[float, float] | None = None


def segment_plan(
    lanes_geojson: str,
    total_distance_m: float,
    battery_range_m: float = 3000,
    fov_h_deg: float = 84.0,
) -> list[Segment]:
    """Pack consecutive lanes and their intervening transits into each battery.

    A battery swap lands at a lane end and resumes at the next lane start. Neither
    export flies the intervening transit. A single oversize lane remains intact.
    """
    geo = json.loads(lanes_geojson)
    geometries = geo.get("geometries", [])
    if not geometries:
        return []

    lanes = [geom["coordinates"] for geom in geometries]
    scale = _longitude_scale(geo)
    outside = set(geo.get("outside_transits", []))
    segments: list[Segment] = []
    start = 0
    while start < len(lanes):
        end = start
        distance = _path_distance_m(lanes[start][:2], scale)
        while end + 1 < len(lanes):
            # End of current lane, all transit bends, then the next survey lane.
            next_points = lanes[end][1:] + lanes[end + 1][:2]
            extra = _path_distance_m(next_points, scale)
            if distance + extra > battery_range_m:
                break
            distance += extra
            end += 1

        subset = geometries[start : end + 1]
        last = {**subset[-1], "coordinates": lanes[end][:2]}
        if "track" in last:  # a segment stops at its last lane end: drop the way onward
            last["track"] = last["track"][: last["lane_end"] + 1]
            last["join"] = []
        subset[-1] = last
        segment_geo = {
            **geo,
            "first_lane": start,
            "geometries": subset,
        }
        if "outside_transits" in geo:
            segment_geo["outside_transits"] = [
                i - start for i in range(start, end) if i in outside
            ]
        swap = end + 1 < len(lanes)
        segments.append(Segment(
            index=len(segments),
            lanes_geojson=json.dumps(segment_geo),
            from_lane=start,
            to_lane=end,
            distance_m=round(distance, 1),
            landing_wpt=tuple(lanes[end][1][:2]) if swap else None,
            resume_wpt=tuple(lanes[end + 1][0][:2]) if swap else None,
        ))
        start = end + 1
    return segments


# ---------------------------------------------------------------------------
# Gap-based re-fly plan generation
# ---------------------------------------------------------------------------


def _gap_polygons(gap_geojson: str) -> list:
    """Every polygon in a coverage run's gap geometry, in stored order."""
    if not gap_geojson or gap_geojson.strip() in ("", "null", "{}"):
        return []

    gap = json.loads(gap_geojson)

    # gap_geojson may be a FeatureCollection of gap polygons, a single
    # Polygon/MultiPolygon, or a GeometryCollection.
    if gap.get("type") == "FeatureCollection":
        geometries = [
            f["geometry"] if isinstance(f, dict) and "geometry" in f else f
            for f in gap.get("features", [])
        ]
    elif gap.get("type") == "GeometryCollection":
        geometries = gap.get("geometries", [])
    else:
        geometries = [gap]

    return [
        polygon
        for geom in geometries
        if isinstance(geom, dict) and geom.get("type") in ("Polygon", "MultiPolygon")
        for polygon in _parts_of_type(_as_valid(shape(geom)), "Polygon")
    ]


def generate_lawnmower_from_gaps(
    gap_geojson: str,
    altitude_ft: float,
    side_overlap: float,
    forward_overlap: float,
    fov_h_deg: float = 84.0,
    fov_v_deg: float = 64.0,
    terrain_follow: bool = False,
    terrain_service: TerrainService | None = None,
    edge_distance_m: float = 0.0,
    edge_geojson: str | None = None,
) -> dict | None:
    """Generate a lawnmower plan covering every gap polygon, and only the gaps.

    Reuses generate_lawnmower against the union of the gap polygons instead of
    the full TargetArea; its lanes are clipped to each gap, so the covered area
    between gaps is not re-flown. Returns None if gap_geojson is empty/null or
    holds no polygon.

    *edge_distance_m* is measured from the drawn area, *edge_geojson*, not from each gap: a
    gap's own edge is ground already photographed, and staying back from it would leave small
    gaps unflown. Without *edge_geojson* the gaps' edges are used, which is stricter.
    """
    polygons = _gap_polygons(gap_geojson)
    if not polygons:
        return None

    # Union so that overlapping gaps are flown once.
    target_geojson = json.dumps(mapping(unary_union(polygons)))

    result = generate_lawnmower(
        target_geojson=target_geojson,
        altitude_ft=altitude_ft,
        side_overlap=side_overlap,
        forward_overlap=forward_overlap,
        fov_h_deg=fov_h_deg,
        fov_v_deg=fov_v_deg,
        terrain_follow=terrain_follow,
        terrain_service=terrain_service,
        edge_distance_m=edge_distance_m,
        edge_geojson=edge_geojson,
    )

    result["source"] = "gap_re_fly"
    return result


def gap_coverage(
    gap_geojson: str,
    lanes_geojson: str,
    altitude_ft: float,
    fov_h_deg: float = 84.0,
) -> list[dict]:
    """Area of each gap polygon, and the fraction of it under the planned lanes' swaths.

    Computed in metres in the gaps' UTM zone. A swath is the survey leg of a lane (not
    the transit to the next one) widened to the camera's ground width at *altitude_ft*,
    with square-cut ends, so ground seen only beyond a lane end is not counted. It
    assumes the height above ground is the requested altitude.
    """
    gaps = _gap_polygons(gap_geojson)
    if not gaps:
        return []
    centre = unary_union(gaps).centroid
    to_metres = pyproj.Transformer.from_crs(
        "EPSG:4326", utm_crs_for(centre.x, centre.y), always_xy=True
    ).transform
    half_width = altitude_ft * 0.3048 * math.tan(math.radians(fov_h_deg / 2))
    swaths = unary_union([
        transform(to_metres, LineString([c[:2] for c in lane["coordinates"][:2]])).buffer(
            half_width, cap_style="flat"
        )
        for lane in json.loads(lanes_geojson)["geometries"]
    ])

    result = []
    for index, gap in enumerate(gaps):
        metric = transform(to_metres, gap)
        fraction = metric.intersection(swaths).area / metric.area if metric.area else 0.0
        result.append({
            "gap_index": index,
            "center": [gap.centroid.x, gap.centroid.y],
            "area_m2": round(metric.area, 1),
            "covered_fraction": round(min(fraction, 1.0), 4),
        })
    return result
