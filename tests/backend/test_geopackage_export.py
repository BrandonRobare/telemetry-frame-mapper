from __future__ import annotations

import json
import sqlite3
import zipfile
from datetime import datetime, timedelta
from xml.etree.ElementTree import fromstring

import pytest

from backend.db.models import (
    FlightLog,
    FlightLogPoint,
    Footprint,
    Image,
    Measurement,
    Reconstruction,
    SessionComparison,
)
from backend.db.models import Session as SessionModel
from tests.sql_statements import recorded_statements

geopandas = pytest.importorskip("geopandas")


def _db(client):
    from backend.main import app

    return app.state.test_db_session


def test_geopackage_export_writes_available_layers_in_target_crs(client, monkeypatch, tmp_path):
    import backend.routers.export as export_router

    exports_dir = tmp_path / "exports"
    monkeypatch.setattr(
        export_router,
        "get_config",
        lambda: type("Config", (), {"exports_dir": str(exports_dir), "target_crs": "EPSG:32617"})(),
    )
    db = _db(client)
    session = SessionModel(name="GeoPackage", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    db.refresh(session)

    image = Image(
        session_id=session.id,
        filename="image.jpg",
        filepath=str(tmp_path / "image.jpg"),
        timestamp=datetime(2026, 7, 17, 12, 0),
        latitude=35.0,
        longitude=-80.0,
        altitude_m=100.0,
        gps_source="exif",
        usable=True,
    )
    db.add(image)
    db.flush()
    db.add(Footprint(
        image_id=image.id,
        geom_geojson=json.dumps({
            "type": "Polygon",
            "coordinates": [[[-80.001, 34.999], [-79.999, 34.999], [-79.999, 35.001],
                             [-80.001, 35.001], [-80.001, 34.999]]],
        }),
        ground_width_m=20.0,
        ground_height_m=20.0,
        heading_estimated=False,
        pitch_oblique=False,
    ))
    flight_log = FlightLog(session_id=session.id, filename="flight.csv", point_count=2)
    db.add(flight_log)
    db.flush()
    db.add_all([
        FlightLogPoint(flight_log_id=flight_log.id, latitude=35.0, longitude=-80.0),
        FlightLogPoint(flight_log_id=flight_log.id, latitude=35.001, longitude=-80.0),
    ])

    gaps_path = tmp_path / "coverage_gaps.json"
    gaps_path.write_text(json.dumps([{"x": 0.0, "y": 0.0, "z": 1.0, "size": 0.5, "level": "thin"}]))
    reconstruction = Reconstruction(
        session_id=session.id,
        status="complete",
        coverage_gaps_path=str(gaps_path),
        geo_transform=json.dumps({
            "scale": 1.0,
            "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            "translation": [0, 0, 0],
            "utm_zone": "17N",
            "utm_origin": [500000, 4000000],
        }),
    )
    db.add(reconstruction)
    db.commit()
    db.refresh(reconstruction)
    db.add(Measurement(
        reconstruction_id=reconstruction.id,
        kind="point",
        points_json=json.dumps([{"lat": 35.0, "lon": -80.0, "alt": 100.0}]),
        value=100.0,
        unit="m",
        label="Marker",
    ))

    diff_path = tmp_path / "comparison.json"
    diff_path.write_text(json.dumps({
        "utm_zone": "17N",
        "new": [{"x": 500001.0, "y": 4000001.0, "z": 2.0, "size": 0.5}],
        "removed": [],
    }))
    comparison = SessionComparison(
        session_a_id=session.id,
        session_b_id=session.id,
        reconstruction_a_id=reconstruction.id,
        reconstruction_b_id=reconstruction.id,
        status="complete",
        diff_path=str(diff_path),
    )
    db.add(comparison)
    db.commit()
    db.refresh(comparison)
    sidecar = exports_dir / str(reconstruction.id) / "dsm.tif"
    sidecar.parent.mkdir(parents=True)
    sidecar.write_bytes(b"not embedded")

    response = client.get(
        f"/export/reconstructions/{reconstruction.id}/geopackage?comparison_id={comparison.id}"
    )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/geopackage+sqlite3")
    package_path = tmp_path / "mapped_products.gpkg"
    package_path.write_bytes(response.content)
    with sqlite3.connect(package_path) as connection:
        layers = {
            row[0] for row in connection.execute("SELECT table_name FROM gpkg_contents")
        }
        references = connection.execute(
            "SELECT product, path, embedded FROM raster_references"
        ).fetchall()
    assert layers == {
        "image_locations",
        "footprints",
        "flight_paths",
        "coverage_gaps",
        "measurements",
        "comparison_change_cells",
        "raster_references",
    }
    assert references == [("dsm", str(sidecar), 0)]
    assert str(geopandas.read_file(package_path, layer="image_locations").crs) == "EPSG:32617"
    assert len(geopandas.read_file(package_path, layer="comparison_change_cells")) == 1


def test_geopackage_export_skips_unavailable_layers(client, monkeypatch, tmp_path):
    import backend.routers.export as export_router

    monkeypatch.setattr(
        export_router,
        "get_config",
        lambda: type(
            "Config", (), {"exports_dir": str(tmp_path / "exports"), "target_crs": "EPSG:32617"}
        )(),
    )
    db = _db(client)
    session = SessionModel(name="Images only", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    reconstruction = Reconstruction(session_id=session.id, status="complete")
    db.add(reconstruction)
    db.add(Image(
        session_id=session.id,
        filename="image.jpg",
        filepath=str(tmp_path / "image.jpg"),
        latitude=35.0,
        longitude=-80.0,
    ))
    db.commit()
    db.refresh(reconstruction)

    response = client.get(f"/export/reconstructions/{reconstruction.id}/geopackage")

    assert response.status_code == 200
    package_path = tmp_path / "images_only.gpkg"
    package_path.write_bytes(response.content)
    with sqlite3.connect(package_path) as connection:
        layers = [row[0] for row in connection.execute("SELECT table_name FROM gpkg_contents")]
    assert layers == ["image_locations"]


def test_gis_project_files_reference_current_geopackage_and_sidecars(client, monkeypatch, tmp_path):
    import backend.routers.export as export_router

    exports_dir = tmp_path / "exports"
    monkeypatch.setattr(
        export_router,
        "get_config",
        lambda: type("Config", (), {"exports_dir": str(exports_dir), "target_crs": "EPSG:32617"})(),
    )
    db = _db(client)
    session = SessionModel(name="GIS projects", folder_path=str(tmp_path))
    db.add(session)
    db.commit()
    reconstruction = Reconstruction(session_id=session.id, status="complete")
    db.add(reconstruction)
    db.add(Image(
        session_id=session.id,
        filename="image.jpg",
        filepath=str(tmp_path / "image.jpg"),
        latitude=35.0,
        longitude=-80.0,
    ))
    db.commit()
    db.refresh(reconstruction)
    output_dir = exports_dir / str(reconstruction.id)
    output_dir.mkdir(parents=True)
    (output_dir / "dsm.tif").write_bytes(b"sidecar")

    response = client.post(f"/export/reconstructions/{reconstruction.id}/gis-project-files")

    assert response.status_code == 200
    assert response.json() == {
        "reconstruction_id": reconstruction.id,
        "files": [
            "mapped_products.gpkg",
            "mapped_products.qgz",
            "mapped_products.lyrx",
            "mapped_products_gis_manifest.json",
        ],
        "layers": ["image_locations"],
        "rasters": ["dsm.tif"],
    }
    qgis_path = output_dir / "mapped_products.qgz"
    with zipfile.ZipFile(qgis_path) as archive:
        assert archive.namelist() == ["mapped_products.qgs"]
        project = fromstring(archive.read("mapped_products.qgs"))
    sources = [node.text for node in project.findall("./maplayers/maplayer/datasource")]
    assert sources == ["./mapped_products.gpkg|layername=image_locations", "./dsm.tif"]
    layer_names = [node.text for node in project.findall("./maplayers/maplayer/layername")]
    assert layer_names == ["image_locations", "dsm"]

    layer_document = json.loads((output_dir / "mapped_products.lyrx").read_text())
    assert layer_document["type"] == "CIMLayerDocument"
    assert [layer["type"] for layer in layer_document["layerDefinitions"]] == [
        "CIMFeatureLayer", "CIMRasterLayer"
    ]
    feature_connection = layer_document["layerDefinitions"][0]["featureTable"]["dataConnection"]
    assert feature_connection["workspaceConnectionString"] == "DATABASE=./mapped_products.gpkg"
    assert feature_connection["dataset"] == "image_locations"
    raster_connection = layer_document["layerDefinitions"][1]["dataConnection"]
    assert raster_connection["workspaceConnectionString"] == "DATABASE=./dsm.tif"
    assert json.loads((output_dir / "mapped_products_gis_manifest.json").read_text()) == {
        "files": response.json()["files"],
        "layers": response.json()["layers"],
        "rasters": response.json()["rasters"],
    }
    first_qgis = qgis_path.read_bytes()
    first_arcgis = (output_dir / "mapped_products.lyrx").read_bytes()
    download = client.get(f"/export/reconstructions/{reconstruction.id}/geopackage")
    assert download.status_code == 200
    assert not list(output_dir.glob(".mapped_products.download-*.gpkg"))
    repeat = client.post(f"/export/reconstructions/{reconstruction.id}/gis-project-files")
    assert repeat.status_code == 200
    assert qgis_path.read_bytes() == first_qgis
    assert (output_dir / "mapped_products.lyrx").read_bytes() == first_arcgis


def test_failed_geopackage_keeps_the_previous_file(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from backend.routers import export
    from backend.services import geopackage_export

    output = tmp_path / "7" / "mapped_products.gpkg"
    output.parent.mkdir()
    output.write_bytes(b"previous")
    monkeypatch.setattr(
        export,
        "get_config",
        lambda: SimpleNamespace(exports_dir=str(tmp_path), target_crs="EPSG:4326"),
    )
    monkeypatch.setattr(export, "_geopackage_layers", lambda *_: {})
    monkeypatch.setattr(export, "_elevation_sidecars", lambda *_: [])

    def partial_write(path, *_):
        path.write_bytes(b"half")
        raise OSError("disk full")

    monkeypatch.setattr(geopackage_export, "write_geopackage", partial_write)
    with pytest.raises(OSError, match="disk full"):
        export._write_mapped_products_geopackage(SimpleNamespace(id=7), None, None)
    assert output.read_bytes() == b"previous"
    assert [path.name for path in output.parent.iterdir()] == ["mapped_products.gpkg"]


def test_missing_geopandas_says_how_to_install_it(tmp_path, monkeypatch):
    import sys

    from backend.services.geopackage_export import write_geopackage

    monkeypatch.setitem(sys.modules, "geopandas", None)
    with pytest.raises(ImportError, match="uv sync --group backend"):
        write_geopackage(tmp_path / "out.gpkg", [], "EPSG:4326", [])


@pytest.mark.parametrize("log_count", [1, 50])
def test_geopackage_flight_paths_use_a_constant_statement_count(
    client, db_engine, monkeypatch, tmp_path, log_count
):
    import backend.routers.export as export_router

    monkeypatch.setattr(
        export_router,
        "get_config",
        lambda: type(
            "Config", (), {"exports_dir": str(tmp_path / "exports"), "target_crs": "EPSG:4326"}
        )(),
    )
    db = _db(client)
    session = SessionModel(name="flights", folder_path=str(tmp_path))
    other = SessionModel(name="other", folder_path=str(tmp_path))
    db.add_all([session, other])
    db.flush()
    reconstruction = Reconstruction(session_id=session.id, status="complete")
    db.add(reconstruction)

    start = datetime(2026, 7, 17, 12, 0)

    def add_log(session_id, name, points):
        log = FlightLog(session_id=session_id, filename=name)
        db.add(log)
        db.flush()
        db.add_all(
            FlightLogPoint(flight_log_id=log.id, timestamp=when, latitude=lat, longitude=lon)
            for when, lat, lon in points
        )
        return log.id

    expected = []
    for i in range(log_count):
        lon = -80.0 + i / 1000
        # Stored out of order, with a tie, a missing time and two unusable coordinates.
        log_id = add_log(session.id, f"log{i}", [
            (start + timedelta(seconds=2), 35.003, lon),
            (start, 35.001, lon),
            (start, 35.002, lon),
            (None, 35.0, lon),
            (start, None, lon),
            (start, 35.0, None),
        ])
        path = [(lon, lat) for lat in (35.0, 35.001, 35.002, 35.003)]
        expected.append((log_id, f"log{i}", 4, path))
    add_log(session.id, "empty", [])
    add_log(session.id, "one valid point", [(start, 35.0, -80.0), (start, None, None)])
    add_log(other.id, "another session", [(start, 35.0, -80.0), (start, 35.1, -80.0)])
    db.commit()

    with recorded_statements(db_engine) as statements:
        response = client.get(f"/export/reconstructions/{reconstruction.id}/geopackage")

    assert response.status_code == 200
    assert len(statements) == 7  # one is the Tesla guard's look at the reconstruction's session
    package_path = tmp_path / "flights.gpkg"
    package_path.write_bytes(response.content)
    paths = geopandas.read_file(package_path, layer="flight_paths")
    assert str(paths.crs) == "EPSG:4326"
    assert list(paths.columns) == ["flight_log_id", "filename", "point_count", "geometry"]
    assert [
        (row.flight_log_id, row.filename, row.point_count, list(row.geometry.coords))
        for row in paths.itertuples()
    ] == expected


def test_failed_gis_project_write_keeps_the_previous_set(tmp_path, monkeypatch):
    from backend.services import gis_project_files

    sqlite3.connect(tmp_path / "mapped_products.gpkg").executescript(
        "CREATE TABLE gpkg_contents (table_name TEXT, data_type TEXT);"
        "INSERT INTO gpkg_contents VALUES ('flight_paths', 'features');"
    )
    gis_project_files.write_gis_project_files(tmp_path)
    before = {path.name: path.read_bytes() for path in tmp_path.iterdir()}
    (tmp_path / "dsm.tif").write_bytes(b"tif")  # so a rewrite would change every file

    def disk_full(*_args):
        raise OSError("disk full")

    monkeypatch.setattr(gis_project_files, "_write_arcgis_layer", disk_full)
    with pytest.raises(OSError, match="disk full"):
        gis_project_files.write_gis_project_files(tmp_path)

    after = {path.name: path.read_bytes() for path in tmp_path.iterdir() if path.suffix != ".tif"}
    assert after == before
