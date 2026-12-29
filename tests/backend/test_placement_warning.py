"""A scene that may be tilted says so in everything measured or exported from it (#1207)."""

import json

import numpy as np
import pytest

from backend.db.models import Annotation, Measurement, Reconstruction, SessionComparison
from backend.db.models import Session as SessionModel
from backend.services.cesium_tiles import build_tileset
from backend.services.elevation_export import export_elevation_geotiff
from backend.services.orthomosaic_export import _write_geotiff
from backend.services.reconstruction.comparisons import ALIGNMENT_WARNING
from backend.services.reconstruction.georef import placement_warning
from backend.services.share_bundle import build_share_manifest

WARNING = "The scene may be tilted."
GEO = {
    "scale": 1.0,
    "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    "translation": [0, 0, 0],
    "utm_zone": "17N",
    "utm_origin": [500000, 4000000],
}


@pytest.mark.parametrize(
    ("stored", "said"),
    [
        ({**GEO, "warning": WARNING}, WARNING),
        (GEO, None),
        (None, None),
        ({"warning": WARNING}, None),
    ],
)
def test_only_a_flagged_transform_that_can_be_used_warns(stored, said):
    rec = Reconstruction(id=1, geo_transform=stored and json.dumps(stored))
    assert placement_warning(rec) == said
    assert build_share_manifest(rec)["placement_warning"] == said


def test_measurement_files_and_geopackage_carry_the_warning(
    client, db_session, tmp_path, monkeypatch
):
    geopandas = pytest.importorskip("geopandas")
    import backend.routers.export as export_router

    config = type("Config", (), {"exports_dir": str(tmp_path), "target_crs": "EPSG:32617"})
    monkeypatch.setattr(export_router, "get_config", config)
    session = SessionModel(name="Pass", folder_path=str(tmp_path))
    db_session.add(session)
    db_session.flush()
    rec = Reconstruction(
        session_id=session.id, status="complete",
        geo_transform=json.dumps({**GEO, "warning": WARNING}),
    )
    db_session.add(rec)
    db_session.flush()
    db_session.add(Measurement(
        reconstruction_id=rec.id, kind="point", value=1.0, unit="m",
        points_json=json.dumps([{"lat": 35.0, "lon": -80.0, "alt": 100.0}]),
    ))
    db_session.commit()

    base = f"/export/reconstructions/{rec.id}"
    assert client.get(f"{base}/measurements.csv").text.rstrip().endswith(WARNING)
    feature = client.get(f"{base}/measurements.geojson").json()["features"][0]
    assert feature["properties"]["placement_warning"] == WARNING

    db_session.add(Annotation(reconstruction_id=rec.id, label="Post", lat=35, lon=-80, alt_m=9))
    db_session.commit()
    marks = client.get(f"/reconstruction/{rec.id}/annotations.geojson").json()["features"]
    assert [mark["properties"]["placement_warning"] for mark in marks] == [WARNING]

    diff = tmp_path / "diff.json"
    diff.write_text("{}")
    comparison = SessionComparison(
        session_a_id=session.id, session_b_id=session.id, reconstruction_a_id=rec.id,
        reconstruction_b_id=rec.id, status="complete", diff_path=str(diff),
    )
    db_session.add(comparison)
    db_session.commit()
    said = client.get(f"/comparisons/{comparison.id}/diff").json()["warning"]
    assert said == f"{ALIGNMENT_WARNING} {WARNING}"

    (tmp_path / "copy.gpkg").write_bytes(client.get(f"{base}/geopackage").content)
    layer = geopandas.read_file(tmp_path / "copy.gpkg", layer="measurements")
    assert layer["placement_warning"].tolist() == [WARNING]


def test_rasters_and_tilesets_carry_the_warning(tmp_path):
    laspy = pytest.importorskip("laspy")
    rasterio = pytest.importorskip("rasterio")
    from pyproj import CRS

    header = laspy.LasHeader(point_format=3, version="1.4")
    header.add_crs(CRS.from_epsg(32617))
    cloud = laspy.LasData(header)
    cloud.x, cloud.y, cloud.z = [1.0, 2.0], [1.0, 2.0], [3.0, 4.0]
    cloud.write(tmp_path / "cloud.las")
    export_elevation_geotiff(
        tmp_path / "cloud.las", tmp_path / "dsm.tif", product="dsm", resolution_m=1.0,
        warning=WARNING,
    )
    image = np.zeros((1, 1, 3), dtype=np.uint8)
    _write_geotiff(tmp_path / "ortho.tif", image, (0, 1, 0, 0, 0, -1), None, WARNING)
    for name in ("dsm.tif", "ortho.tif"):
        with rasterio.open(tmp_path / name) as dataset:
            assert dataset.tags()["TIFFTAG_IMAGEDESCRIPTION"] == WARNING

    photo = type("Photo", (), {"latitude": 35.0, "longitude": -80.0, "altitude_m": 50.0})
    tileset = build_tileset([photo], None, geo_transform={**GEO, "warning": WARNING})
    assert tileset["asset"]["extras"] == {"placement_warning": WARNING}


def test_a_point_cloud_file_carries_the_warning(tmp_path, monkeypatch):
    laspy = pytest.importorskip("laspy")
    from backend.services.reconstruction import pointcloud

    config = type("Config", (), {"exports_dir": str(tmp_path)})
    monkeypatch.setattr(pointcloud, "get_config", config)
    model = tmp_path / "sparse" / "0"
    model.mkdir(parents=True)
    (model / "points3D.txt").write_text("1 0 0 0 1 2 3 0.1\n2 10 0 0 4 5 6 0.1\n")
    (tmp_path / "geo_transform.json").write_text(json.dumps({**GEO, "warning": WARNING}))
    ply = tmp_path / "splat.ply"
    ply.write_text(
        "ply\nformat ascii 1.0\nelement vertex 1\n"
        + "".join(f"property float {axis}\n" for axis in "xyz")
        + "end_header\n0 0 0\n"
    )
    cloud = laspy.read(pointcloud._export_point_cloud(tmp_path, ply, tmp_path / "cloud.las"))
    notes = [vlr.record_data for vlr in cloud.header.vlrs if vlr.user_id == "TFM"]
    assert notes == [WARNING.encode()]
