"""Surface heights under scene points, read from a reconstruction's trained splat.

Frames: the splat PLY, COLMAP and the browser viewer share one frame (the viewer adds
the splat with no transform; only its camera's up vector differs). That frame is
arbitrarily scaled, rotated and tilted, so "up" is none of its axes. The solved
geo-transform maps it to metres::

    [easting, northing, height] = scale * R @ p + translation + [origin_e, origin_n, 0]

Everything here happens after that mapping, where height is a coordinate. Height is in
the vertical frame of the photos' altitudes (for DJI, usually metres above take-off).

Source: the Gaussian centres of the full trained splat. COLMAP's sparse points sit only
on texture and leave most of a surface empty. Splats bring floaters, so faint and very
large Gaussians are dropped and a height needs several neighbours that agree on it.
"""

from __future__ import annotations

import json
import math
import threading
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np

from .ply_io import _split_header

# ponytail: fixed knobs, chosen on synthetic clouds. Tune them against a surveyed site.
SEARCH_RADIUS_M = 1.0  # a Gaussian further away than this says nothing about a point
NEIGHBOURS = 16  # heights are the median of at most this many nearest Gaussians
MIN_NEIGHBOURS = 4
LAYER_GAP_M = 0.5  # a bigger vertical jump between neighbours separates two layers
MIN_OPACITY = 0.5
MAX_GAUSSIAN_SIZE_M = 1.0  # one-sigma extent; bigger ones are sky and background smears

PICK_RADII_M = (0.25, 0.5, SEARCH_RADIUS_M)  # tried in turn around a line of sight

MAX_QUERY_POINTS = 20_000
MAX_GAUSSIANS = 5_000_000  # a bigger splat is read at an even stride
_READ_ROWS = 250_000
_HEADER_BYTES = 65_536
_MAX_EXTENT_M = 1e6  # stray centres beyond this would overflow the cell keys
_CELL_M = 0.25
_MAX_PER_CELL = 32  # bounds the neighbours one query can touch
_REACH = math.ceil(SEARCH_RADIUS_M / _CELL_M)


class SurfaceUnavailableError(ValueError):
    """The splat has nothing that can be read as a surface."""


@dataclass(frozen=True)
class SplatSurface:
    """Usable Gaussian centres as float32 [east, north, height] m from the UTM origin."""

    points: np.ndarray  # sorted by cell key
    keys: np.ndarray
    corner: np.ndarray  # south-west corner of cell (0, 0)
    rows: int
    stride: int  # keys per row; wider than the grid so a window never wraps a row
    median_height_m: float

    def heights(self, scene_points: np.ndarray, geo: dict) -> list[float | None]:
        """Surface height (m) at each scene point's ground position, None where unknown."""
        metres = _scene_to_metres(scene_points, geo)
        cells = np.floor((metres[:, :2] - self.corner) / _CELL_M)
        # Far-away points all land just outside the grid, where no window finds anything.
        columns = np.clip(cells[:, 0], -2 * _REACH, self.stride).astype(np.int64)
        rows = np.clip(cells[:, 1], -2 * _REACH, self.rows + 2 * _REACH).astype(np.int64)
        window = np.arange(-_REACH, _REACH + 1)
        first = np.clip(columns - _REACH, 0, self.stride - 1)
        last = np.clip(columns + _REACH, -1, self.stride - 1)
        base = (rows[:, None] + window) * self.stride
        starts = np.searchsorted(self.keys, base + first[:, None], side="left")
        stops = np.searchsorted(self.keys, base + last[:, None], side="right")
        return [
            _height_from_neighbours(
                np.concatenate([self.points[a:b] for a, b in zip(lo, hi, strict=True)]),
                position,
            )
            for lo, hi, position in zip(starts, stops, metres[:, :2], strict=True)
        ]

    def first_hit(
        self, origin: np.ndarray, direction: np.ndarray, geo: dict
    ) -> list[float] | None:
        """Scene point where a scene-frame ray first meets the surface, None if it does not.

        Works on the Gaussians around the ray, not on heights: a height is a median over a
        patch of ground, which blurs walls and wears box edges away, so a ray to a roof's
        edge would pass over it and land far behind.
        """
        unit = direction / np.linalg.norm(direction)
        towards = np.array(geo["rotation"], dtype=np.float64) @ unit
        distance = _distance_to_surface(
            self.points, _scene_to_metres(origin[None], geo)[0], towards
        )
        return None if distance is None else (origin + unit * (distance / geo["scale"])).tolist()


def _surrounds(x: np.ndarray, y: np.ndarray) -> bool:
    """Whether the offsets lie on all sides of the origin and not in one half-plane."""
    angles = np.sort(np.arctan2(y, x))
    return max(np.diff(angles).max(), angles[0] + 2 * math.pi - angles[-1]) < math.pi


def _distance_to_surface(
    points: np.ndarray, origin: np.ndarray, towards: np.ndarray
) -> float | None:
    """Metres along a ray to the first Gaussians that surround it, seen along the ray."""
    offsets = points - origin.astype(np.float32)
    along = offsets @ towards.astype(np.float32)
    length_sq = np.einsum("ij,ij->i", offsets, offsets)
    # float32 is too coarse to decide far from the camera, so keep a margin here.
    near = (along > 0) & (length_sq - along**2 <= SEARCH_RADIUS_M**2 + 1e-6 * length_sq)
    offsets = points[near] - origin
    along = offsets @ towards
    offsets, along = offsets[np.argsort(along)], np.sort(along)
    across = np.linalg.svd(towards[None])[2][1:]  # two axes perpendicular to the ray
    x, y = across @ offsets.T
    off_axis_sq = x**2 + y**2

    hit = None
    for radius in PICK_RADII_M:
        inside = off_axis_sq <= radius**2
        depth, u, v = along[inside], x[inside], y[inside]
        stops = np.searchsorted(depth, depth + min(2 * radius, 1.0), side="right")
        for first, stop in enumerate(stops):
            if stop - first < MIN_NEIGHBOURS or not _surrounds(u[first:stop], v[first:stop]):
                continue
            # A plane through the group stays right on slopes, where a median leans to one side.
            group = np.column_stack([np.ones(stop - first), u[first:stop], v[first:stop]])
            fitted = np.linalg.lstsq(group, depth[first:stop], rcond=None)[0][0]
            found = float(np.clip(fitted, depth[first], depth[stop - 1]))
            break
        else:
            continue
        # A narrow look places the point best. A wider one only counts for a surface with so
        # few Gaussians that the narrow look went through it.
        if hit is None or found < hit - SEARCH_RADIUS_M:
            hit = found
        if first == 0:
            break  # nothing in front was passed over
    return hit


def _height_from_neighbours(candidates: np.ndarray, position: np.ndarray) -> float | None:
    offsets = candidates[:, :2] - position
    distance_sq = (offsets**2).sum(axis=1)
    near = np.flatnonzero(distance_sq <= SEARCH_RADIUS_M**2)
    near = near[np.argsort(distance_sq[near])]
    closest = set(near[:NEIGHBOURS].tolist())

    # Take the highest layer that surrounds the point and is well represented right at
    # it. A roof wins over the floor under it, a few floaters do not win over the ground,
    # and beside a wall the ground wins because all of the roof lies to one side.
    by_height = near[np.argsort(-candidates[near, 2], kind="stable")]
    breaks = np.flatnonzero(-np.diff(candidates[by_height, 2]) > LAYER_GAP_M) + 1
    for layer in np.split(by_height, breaks):
        if len(closest.intersection(layer.tolist())) < MIN_NEIGHBOURS:
            continue
        # Interpolate only: data on one side of the point says nothing about it.
        if not _surrounds(offsets[layer, 0], offsets[layer, 1]):
            continue
        nearest = layer[np.argsort(distance_sq[layer])[:NEIGHBOURS]]
        return round(float(np.median(candidates[nearest, 2])), 4)
    return None


def _scene_to_metres(points: np.ndarray, geo: dict) -> np.ndarray:
    """Scene points as [east, north, height] m, east and north from the UTM origin."""
    from .reconstruction import _world_points_to_utm

    # Leaving the UTM origin out keeps float32 storage precise to well under 1 mm.
    return _world_points_to_utm(
        np.asarray(points, dtype=np.float64), {**geo, "utm_origin": [0.0, 0.0]}
    )


def _read_usable_centres(path: Path, scale: float) -> np.ndarray:
    """Scene positions of solid, compact Gaussians, read in bounded chunks."""
    with path.open("rb") as handle:
        head = handle.read(_HEADER_BYTES)
        header, body = _split_header(head)
        lines = [line.split() for line in header.splitlines()]
        if ["format", "binary_little_endian", "1.0"] not in lines:
            raise RuntimeError("Splat PLY is not binary little-endian")
        elements = [line for line in lines if line[:1] == ["element"]]
        properties = [line for line in lines if line[:1] == ["property"]]
        if len(elements) != 1 or any(line[1] != "float" for line in properties):
            raise RuntimeError("Splat PLY does not have the 3DGS layout")
        row = np.dtype([(line[2], "<f4") for line in properties])
        remaining = int(elements[0][2])
        stride = max(1, math.ceil(remaining / MAX_GAUSSIANS))
        min_logit = math.log(MIN_OPACITY / (1 - MIN_OPACITY))
        max_log_size = math.log(MAX_GAUSSIAN_SIZE_M / scale)

        handle.seek(len(head) - len(body))
        kept = []
        while remaining:
            rows = np.fromfile(handle, dtype=row, count=min(remaining, _READ_ROWS))
            if not len(rows):
                raise RuntimeError("Splat PLY is truncated")
            remaining -= len(rows)
            rows = rows[::stride]
            xyz = np.column_stack([rows["x"], rows["y"], rows["z"]])
            size = np.max([rows["scale_0"], rows["scale_1"], rows["scale_2"]], axis=0)
            solid = (rows["opacity"] >= min_logit) & (size <= max_log_size)
            kept.append(xyz[solid & np.isfinite(xyz).all(axis=1)])
    return np.concatenate(kept) if kept else np.empty((0, 3), dtype=np.float32)


def _build_surface(path: Path, geo: dict) -> SplatSurface:
    points = _scene_to_metres(_read_usable_centres(path, float(geo["scale"])), geo)
    points = points[(np.abs(points) < _MAX_EXTENT_M).all(axis=1)]
    if len(points) < MIN_NEIGHBOURS:
        raise SurfaceUnavailableError("The splat has no solid Gaussians to read a surface from")
    corner = points[:, :2].min(axis=0)
    cells = np.floor((points[:, :2] - corner) / _CELL_M).astype(np.int64)
    columns, rows = (int(n) + 1 for n in cells.max(axis=0))
    stride = columns + 2 * _REACH + 1
    keys = cells[:, 1] * stride + cells[:, 0]
    order = np.argsort(keys, kind="stable")
    keys = keys[order]

    # Thin crowded cells evenly.
    _, first, inverse, counts = np.unique(
        keys, return_index=True, return_inverse=True, return_counts=True
    )
    rank = np.arange(len(keys)) - first[inverse]
    size = counts[inverse]
    kept = (size <= _MAX_PER_CELL) | (
        rank * _MAX_PER_CELL // size != (rank - 1) * _MAX_PER_CELL // size
    )
    points = points[order[kept]].astype(np.float32)
    return SplatSurface(
        points=points,
        keys=keys[kept],
        corner=corner,
        rows=rows,
        stride=stride,
        median_height_m=round(float(np.median(points[:, 2])), 4),
    )


@lru_cache(maxsize=1)
def _cached_surface(path: Path, _mtime_ns: int, _size: int, geo_json: str) -> SplatSurface:
    return _build_surface(path, json.loads(geo_json))


# ponytail: one lock and one cached surface, so two sites queried in turn rebuild each
# time. Raise maxsize if that shows up; each entry can hold about 100 MB.
_build_lock = threading.Lock()


def load_surface(path: Path, geo: dict) -> SplatSurface:
    """Surface for *path* under *geo*, rebuilt whenever the file or transform changes."""
    stat = path.stat()
    with _build_lock:
        return _cached_surface(
            path, stat.st_mtime_ns, stat.st_size, json.dumps(geo, sort_keys=True)
        )
