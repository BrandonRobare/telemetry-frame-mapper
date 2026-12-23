"""LAS/LAZ point-cloud export from the COLMAP points and the splat."""

from __future__ import annotations

import os
from pathlib import Path

from backend.core.config import get_config
from backend.core.paths import confine_path
from backend.services.colmap_io import _pick_best_submodel
from backend.services.reconstruction.georef import (
    _LOCAL_FRAME_GEO,
    _extract_geo_transform,
    _utm_epsg,
    _world_points_to_utm,
)
from backend.services.semantic_labels import is_sidecar_stale, read_sidecar


def _read_colmap_points3d(points3d_txt: Path) -> tuple:
    """Return COLMAP sparse XYZ and RGB arrays from points3D.txt."""
    import numpy as np

    if not points3d_txt.exists():
        raise RuntimeError(f"COLMAP points file not found: {points3d_txt}")

    xyz: list[list[float]] = []
    rgb: list[list[int]] = []
    for line in points3d_txt.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 7:
            continue
        xyz.append([float(parts[1]), float(parts[2]), float(parts[3])])
        rgb.append([int(parts[4]), int(parts[5]), int(parts[6])])

    if not xyz:
        raise RuntimeError("COLMAP points3D.txt contains no sparse points")

    return np.array(xyz, dtype=np.float64), np.array(rgb, dtype=np.uint8)


def _ply_dtype_for(property_type: str):
    import numpy as np

    type_map = {
        "char": np.int8,
        "int8": np.int8,
        "uchar": np.uint8,
        "uint8": np.uint8,
        "short": np.int16,
        "int16": np.int16,
        "ushort": np.uint16,
        "uint16": np.uint16,
        "int": np.int32,
        "int32": np.int32,
        "uint": np.uint32,
        "uint32": np.uint32,
        "float": np.float32,
        "float32": np.float32,
        "double": np.float64,
        "float64": np.float64,
    }
    try:
        return type_map[property_type]
    except KeyError as exc:
        raise RuntimeError(f"Unsupported PLY property type: {property_type}") from exc


def _load_ply_positions_and_colors(ply_path: Path) -> tuple:
    """Load Gaussian positions and optional RGB colors from a scalar vertex PLY."""
    import numpy as np

    data = ply_path.read_bytes()
    # Accept both Unix (\n) and Windows (\r\n) line endings in the PLY header.
    for _marker in (b"\nend_header\r\n", b"\nend_header\n"):
        try:
            header_end = data.index(_marker) + len(_marker)
            break
        except ValueError:
            continue
    else:
        raise RuntimeError("PLY end_header marker not found")
    header_text = data[:header_end].decode("ascii", errors="replace")

    vertex_count = 0
    vertex_properties: list[tuple[str, str]] = []
    in_vertex = False
    is_binary_little = False
    for line in header_text.splitlines():
        if line.startswith("format binary_little_endian"):
            is_binary_little = True
        elif line.startswith("element vertex"):
            vertex_count = int(line.split()[-1])
            in_vertex = True
        elif line.startswith("element "):
            in_vertex = False
        elif in_vertex and line.startswith("property "):
            parts = line.split()
            if parts[1] == "list":
                raise RuntimeError("PLY list properties are not supported for point cloud export")
            vertex_properties.append((parts[2], parts[1]))

    if vertex_count == 0:
        raise RuntimeError("PLY contains no vertices")

    body = data[header_end:]
    names = [name for name, _type in vertex_properties]

    if is_binary_little:
        dtype = np.dtype([
            (name, _ply_dtype_for(prop_type)) for name, prop_type in vertex_properties
        ])
        vertices = np.frombuffer(body[: vertex_count * dtype.itemsize], dtype=dtype)
        columns = {name: vertices[name] for name in names}
    else:
        rows = [
            r.split()
            for r in body.decode("ascii", errors="replace").splitlines()[:vertex_count]
        ]
        columns = {
            name: np.array([row[index] for row in rows], dtype=_ply_dtype_for(prop_type))
            for index, (name, prop_type) in enumerate(vertex_properties)
        }

    for required in ("x", "y", "z"):
        if required not in columns:
            raise RuntimeError(f"PLY is missing {required} vertex property")

    xyz = np.column_stack([columns["x"], columns["y"], columns["z"]]).astype(np.float64)

    if {"red", "green", "blue"} <= set(columns):
        rgb = np.column_stack([columns["red"], columns["green"], columns["blue"]])
        return xyz, np.clip(rgb, 0, 255).astype(np.uint8)

    if {"f_dc_0", "f_dc_1", "f_dc_2"} <= set(columns):
        sh_c0 = 0.28209479177387814
        rgb_float = 0.5 + sh_c0 * np.column_stack(
            [columns["f_dc_0"], columns["f_dc_1"], columns["f_dc_2"]]
        ).astype(np.float64)
        return xyz, np.clip(rgb_float, 0.0, 1.0) * 255.0

    return xyz, None

# Both axes of the distance matrix are blocked at this size, so the working set
# stays at two _NEAREST_BLOCK ** 2 float64 arrays (16 MiB) whatever the cloud
# size. Larger blocks measured no faster — the reduction is bandwidth-bound.
_NEAREST_BLOCK = 1024


def _nearest_gaussian_indices(points_xyz, gaussian_xyz):
    """Return nearest Gaussian index for each point, blocked to bound memory use.

    Squared distance is the ``‖b‖² - 2·a·b`` expansion — ``‖a‖²`` is constant
    along a row and so cannot change the argmin — which keeps the working array
    at ``(points_block, gaussian_block)`` instead of materialising a
    ``(points, gaussians, 3)`` difference (12 GB at a million Gaussians, #633).

    The expansion is accurate to a couple of ULP, so it can only disagree with a
    difference-of-coordinates argmin about Gaussians that are equidistant to
    within float64 noise — for those either answer is as right as the other.
    """
    import numpy as np

    # Still a brute-force O(points x gaussians) scan, ~1.6 s per billion
    # pairs, so a full-preset export (1M Gaussians) remains minutes of CPU. Only a
    # spatial index fixes that, and none is in the lock file — add scipy's cKDTree
    # if the export becomes slow enough to matter.

    points_xyz = np.asarray(points_xyz, dtype=np.float64)
    gaussian_xyz = np.asarray(gaussian_xyz, dtype=np.float64)
    if len(gaussian_xyz) == 0:
        return np.full(len(points_xyz), -1, dtype=np.int64)

    # Center both clouds first: for a cloud far from the origin (UTM eastings,
    # say) the ‖b‖² and 2·a·b terms would dwarf the distances being compared and
    # the cancellation could pick the wrong Gaussian.
    origin = gaussian_xyz.mean(axis=0)
    points = points_xyz - origin
    gaussians = gaussian_xyz - origin
    gaussian_sq = np.einsum("ij,ij->i", gaussians, gaussians)

    indices = np.empty(len(points), dtype=np.int64)
    for start in range(0, len(points), _NEAREST_BLOCK):
        chunk = points[start : start + _NEAREST_BLOCK]
        best_distance = np.full(len(chunk), np.inf)
        best_index = np.zeros(len(chunk), dtype=np.int64)
        for offset in range(0, len(gaussians), _NEAREST_BLOCK):
            block = chunk @ gaussians[offset : offset + _NEAREST_BLOCK].T
            block *= -2.0
            block += gaussian_sq[offset : offset + _NEAREST_BLOCK]
            block_min = block.min(axis=1)
            # Strict `<` leaves ties with the earlier block, so Gaussians at the
            # same coordinates (identical distances, bit for bit) resolve to the
            # lowest index whichever blocks they land in, as a full-row argmin did.
            closer = block_min < best_distance
            best_index = np.where(closer, block.argmin(axis=1) + offset, best_index)
            best_distance = np.where(closer, block_min, best_distance)
        indices[start : start + _NEAREST_BLOCK] = best_index
    return indices


def _nearest_gaussian_colors(points_xyz, gaussian_xyz, gaussian_rgb, fallback_rgb):
    """Color each COLMAP point from the nearest Gaussian, falling back to COLMAP RGB."""
    import numpy as np

    if gaussian_rgb is None or len(gaussian_xyz) == 0:
        return fallback_rgb

    nearest = _nearest_gaussian_indices(points_xyz, gaussian_xyz)
    return np.clip(gaussian_rgb[nearest], 0, 255).astype(np.uint8)


def _semantic_labels_to_asprs(
    points_xyz,
    gaussian_xyz,
    labels,
):
    """Transfer per-Gaussian project classes to ASPRS LAS classification codes."""
    import numpy as np

    mapping = np.array([2, 5, 6, 1, 9, 1], dtype=np.uint8)
    classifications = np.zeros(len(points_xyz), dtype=np.uint8)
    if len(gaussian_xyz) == 0 or len(labels) == 0:
        return classifications

    nearest = _nearest_gaussian_indices(points_xyz, gaussian_xyz)
    valid = (nearest >= 0) & (nearest < len(labels))
    source = np.asarray(labels, dtype=np.uint8)
    mapped = np.zeros(len(points_xyz), dtype=np.uint8)
    class_valid = valid & (source[nearest.clip(min=0)] < len(mapping))
    mapped[class_valid] = mapping[source[nearest[class_valid]]]
    classifications[valid] = mapped[valid]
    return classifications


def _semantic_sidecar_for_splat(splat_path: Path) -> Path:
    return splat_path.parent / "semantic_labels.npz"


def _write_las_laz(las, output_path: Path) -> None:
    """Write *las* as a LAZ-compressed file via an available laspy backend.

    Raises RuntimeError if no LAZ backend (lazrs or laszip) is available.
    """
    import laspy

    try:
        # output_path has a .laz suffix, so laspy.LasData.write() detects and
        # enables compression itself, picking whichever of lazrs/laszip is
        # installed (laspy.LazBackend.detect_available()).
        las.write(str(output_path))
    except laspy.errors.LaspyException as exc:
        raise RuntimeError(
            "No LAZ backend available. Install laspy[lazrs] or laspy[laszip] "
            f"to enable compressed point-cloud export. laspy error: {exc}"
        ) from exc


def _export_point_cloud(
    colmap_dir: Path,
    splat_path: Path,
    output_path: Path,
    *,
    laz_backend: bool = False,
) -> Path:
    """Export COLMAP sparse points as a colored LAS 1.4 / LAZ point cloud.

    When *laz_backend* is True and a LAZ-compatible backend (lazrs or laszip)
    is available, the output is written as a compressed LAZ file.  Falls back
    to standard LAS 1.4 when the backend is unavailable or *laz_backend* is
    False (the default).
    """
    import tempfile

    import laspy
    import numpy as np
    from pyproj import CRS

    cfg = get_config()
    output_path = confine_path(output_path, Path(cfg.exports_dir))

    points_xyz, colmap_rgb = _read_colmap_points3d(
        _pick_best_submodel(colmap_dir / "sparse") / "points3D.txt"
    )
    gaussian_xyz, gaussian_rgb = _load_ply_positions_and_colors(splat_path)
    colors = _nearest_gaussian_colors(points_xyz, gaussian_xyz, gaussian_rgb, colmap_rgb)

    classifications = None
    semantic_sidecar = _semantic_sidecar_for_splat(splat_path)
    # A stale (older-schema / count-mismatched) sidecar holds wrong labels — treat
    # it as absent so the export is unclassified rather than misclassified (#498).
    if not is_sidecar_stale(semantic_sidecar, len(gaussian_xyz)):
        sidecar = read_sidecar(semantic_sidecar)
        classifications = _semantic_labels_to_asprs(
            points_xyz,
            gaussian_xyz,
            sidecar["labels"],
        )

    # A non-georeferenced reconstruction (no solved transform) exports in the
    # local COLMAP frame with no CRS attached — honest, not falsely georeferenced.
    geo = _extract_geo_transform(colmap_dir) or _LOCAL_FRAME_GEO
    output_xyz = _world_points_to_utm(points_xyz, geo)

    header = laspy.LasHeader(point_format=3, version="1.4")
    header.scales = np.array([0.001, 0.001, 0.001])
    header.offsets = output_xyz.min(axis=0)
    epsg = _utm_epsg(str(geo.get("utm_zone", "")))
    if epsg is not None:
        header.add_crs(CRS.from_epsg(epsg))

    las = laspy.LasData(header)
    las.x = output_xyz[:, 0]
    las.y = output_xyz[:, 1]
    las.z = output_xyz[:, 2]
    las.red = colors[:, 0].astype(np.uint16) * 257
    las.green = colors[:, 1].astype(np.uint16) * 257
    las.blue = colors[:, 2].astype(np.uint16) * 257
    if classifications is not None:
        las.classification = classifications

    output_path.parent.mkdir(parents=True, exist_ok=True)

    # laspy opens the destination file before it picks/initialises a backend,
    # so a failed write (missing LAZ backend, disk full, ...) would otherwise
    # leave a partial file sitting at output_path. The router only re-exports
    # `if not canonical.exists()`, so that partial file would then be served
    # forever. Write to a sibling temp file (same dir => same filesystem, so
    # the rename is atomic) and only publish it on success.
    tmp_fd, tmp_name = tempfile.mkstemp(
        suffix=output_path.suffix, dir=output_path.parent
    )
    os.close(tmp_fd)
    tmp_path = Path(tmp_name)
    try:
        if laz_backend:
            _write_las_laz(las, tmp_path)
        else:
            las.write(tmp_path)
        os.replace(tmp_path, output_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return output_path
