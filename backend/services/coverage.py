from __future__ import annotations

import json

import numpy as np
import pyproj
import shapely
from shapely import STRtree
from shapely.geometry import mapping, shape
from shapely.ops import transform, unary_union

from .geometry import utm_crs_for


def run_coverage(footprint_geojsons: list[str], target_geojson: str) -> dict:
    """Returns covered_area_m2, coverage_pct, gap_geojson, overlap_geojson.

    Computes area in a projected CRS (UTM auto-zone from the target centroid)
    so that area numbers are real m², not square degrees.
    """
    target = shape(json.loads(target_geojson))
    if not footprint_geojsons:
        return {
            "covered_area_m2": 0.0,
            "coverage_pct": 0.0,
            "gap_geojson": target_geojson,
            "overlap_geojson": None,
        }
    polys = [shape(json.loads(g)) for g in footprint_geojsons]

    # Determine UTM CRS from the target centroid
    centroid = target.centroid
    utm_crs = utm_crs_for(centroid.x, centroid.y)
    to_utm = pyproj.Transformer.from_crs("EPSG:4326", utm_crs, always_xy=True).transform
    to_wgs84 = pyproj.Transformer.from_crs(utm_crs, "EPSG:4326", always_xy=True).transform

    # Project all geometries to UTM for area computation
    target_utm = transform(to_utm, target)
    polys_utm = [transform(to_utm, p) for p in polys]

    union_utm = unary_union(polys_utm)
    covered_utm = union_utm.intersection(target_utm)
    gap_utm = target_utm.difference(union_utm)

    # Compute pairwise overlap (double-coverage regions) in UTM. Only footprints
    # whose bounding boxes meet can intersect.
    footprints = np.array(polys_utm, dtype=object)
    first, second = STRtree(footprints).query(footprints)
    once = first < second
    first, second = first[once], second[once]
    # The tree's hit order is unspecified and union results depend on input order.
    order = np.lexsort((second, first))
    pieces = shapely.intersection(footprints[first[order]], footprints[second[order]])
    pieces = pieces[~shapely.is_empty(pieces)]
    overlap_utm = unary_union(pieces) if len(pieces) else None
    overlap_wgs84 = transform(to_wgs84, overlap_utm) if overlap_utm else None

    covered_area_m2 = covered_utm.area
    pct = (covered_utm.area / target_utm.area * 100) if target_utm.area > 0 else 0.0

    # Project gap back to WGS84 for GeoJSON output
    gap_wgs84 = transform(to_wgs84, gap_utm) if not gap_utm.is_empty else None

    return {
        "covered_area_m2": round(covered_area_m2, 2),
        "coverage_pct": round(pct, 2),
        "gap_geojson": json.dumps(mapping(gap_wgs84)) if gap_wgs84 else None,
        "overlap_geojson": json.dumps(mapping(overlap_wgs84)) if overlap_wgs84 else None,
    }
