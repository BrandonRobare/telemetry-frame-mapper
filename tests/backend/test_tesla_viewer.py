"""Offline review server contract using the synthetic Dashsplat release."""

import hashlib
import json
import subprocess
import sys
import threading
from dataclasses import replace
from http.client import HTTPConnection
from types import SimpleNamespace

import pytest

from backend.services.tesla.scene import inspect_scene
from backend.services.tesla.snapshot import build_snapshot
from scripts import check_tesla_viewer
from scripts import inspect_tesla_scene as review
from tests.backend.test_tesla_scene import build_scene

pytestmark = pytest.mark.integration


@pytest.fixture
def viewer_build(tmp_path, monkeypatch):
    folder = tmp_path / "dist-tesla"
    folder.mkdir()
    (folder / "tesla.html").write_bytes(b'<script src="/inspect.js"></script>')
    (folder / "inspect.js").write_bytes(b"// local viewer")
    (folder / "unlisted.txt").write_bytes(b"private")
    monkeypatch.setattr(review, "_BUILD", folder)
    return folder


def _request(server, path, method="GET", **headers):
    connection = HTTPConnection(*server.server_address, timeout=3)
    try:
        connection.request(method, path, headers=headers)
        response = connection.getresponse()
        return response.status, response.headers, response.read()
    finally:
        connection.close()


def test_inspector_serves_only_verified_bytes_and_public_manifest(tmp_path, viewer_build):
    root = build_scene(tmp_path)
    output = tmp_path / "snapshot"
    server, receipt = review.inspection_server(root, 1, output)
    with server:
        assert server.server_address[0] == "127.0.0.1"
        thread = threading.Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        try:
            assert _request(server, "/")[2] == (viewer_build / "tesla.html").read_bytes()
            assert _request(server, "/inspect.js")[2] == (viewer_build / "inspect.js").read_bytes()
            status, headers, data = _request(server, "/scene.json")
            assert status == 200 and headers["Content-Type"] == "application/json"
            manifest = json.loads(data)
            assert manifest["time_s"] == 1
            assert manifest["count"] == 4 and manifest["input_count"] == 5
            assert manifest["excluded_layers"] == ["mover"]
            assert manifest["missing_ground_atlas"]
            assert manifest["bounds"] == [-1, -3, 1, 1, -1, 3]
            assert manifest["cameras"][1] == {
                "time_s": 1,
                "position": [-2.5, -1, 0],
                "forward": [1, 0, 0],
                "up": [0, -1, 0],
            }
            assert "source_sha256" not in manifest and str(tmp_path).encode() not in data

            # A change after publication cannot redirect the running server to different bytes.
            original = (output / "snapshot.ply").read_bytes()
            (output / "snapshot.ply").write_bytes(b"untrusted replacement")
            status, headers, ply = _request(server, "/snapshot.ply")
            assert status == 200 and ply == original
            assert len(ply) == int(headers["Content-Length"]) == receipt.size_bytes
            assert hashlib.sha256(ply).hexdigest() == manifest["sha256"] == receipt.sha256
            assert headers["Cache-Control"] == "no-store"
            assert headers["Cross-Origin-Resource-Policy"] == "same-origin"
            assert "Access-Control-Allow-Origin" not in headers
            for path in (
                "/drive.json",
                "/receipt.json",
                "/tiles/dense_0_0.ply",
                "/unlisted.txt",
                "/../inspect.js",
                "/%2e%2e/drive.json",
                "/snapshot.ply?file=/etc/passwd",
            ):
                assert _request(server, path)[0] == 404
            assert _request(server, "/snapshot.ply", "POST")[0] == 501
            assert _request(server, "/", Host="rebound.example")[0] == 403
            assert _request(server, "/scene.json", Origin="https://foreign.example")[0] == 403
            for site in ("same-site", "cross-site"):
                assert _request(server, "/snapshot.ply", **{"Sec-Fetch-Site": site})[0] == 403
        finally:
            server.shutdown()
            thread.join()


def test_reject_changed_or_redirected_output_before_serving(tmp_path):
    output = tmp_path / "snapshot"
    receipt = build_snapshot(inspect_scene(build_scene(tmp_path)), 1, output)
    path = output / "snapshot.ply"
    original = path.read_bytes()
    with pytest.raises(ValueError, match="path"):
        review._verified_ply(output, replace(receipt, file="../drive.json"))
    for data in (original + b"x", original[:-1], b"x" + original[1:]):
        path.write_bytes(data)
        with pytest.raises(ValueError, match="receipt"):
            review._verified_ply(output, receipt)
    other = tmp_path / "private.ply"
    other.write_bytes(original)
    path.unlink()
    path.symlink_to(other)
    with pytest.raises(ValueError, match="path"):
        review._verified_ply(output, receipt)
    path.unlink()
    path.hardlink_to(other)
    with pytest.raises(ValueError, match="path"):
        review._verified_ply(output, receipt)


def test_missing_or_redirected_viewer_build_stops_before_conversion(tmp_path, viewer_build):
    output = tmp_path / "snapshot"
    root = build_scene(tmp_path)
    script = viewer_build / "inspect.js"
    script.unlink()
    with pytest.raises(ValueError, match="vite.tesla.config.ts"):
        review.inspection_server(root, 1, output)
    script.symlink_to(root / "drive.json")
    with pytest.raises(ValueError, match="vite.tesla.config.ts"):
        review.inspection_server(root, 1, output)
    script.unlink()
    script.hardlink_to(root / "drive.json")
    with pytest.raises(ValueError, match="vite.tesla.config.ts"):
        review.inspection_server(root, 1, output)
    assert not output.exists()


@pytest.mark.parametrize("timeout", [False, True])
def test_browser_check_releases_each_server_and_output(viewer_build, monkeypatch, timeout):
    servers = {}
    outputs = []

    def start_server(root, time_s, output):
        server, receipt = review.inspection_server(root, time_s, output)
        servers[server.server_port] = server
        outputs.append(output)
        return server, receipt

    def browser(command, **options):
        assert command[0] == "node" and command[1].endswith("check-tesla-viewer.mjs")
        assert options["check"] and options["timeout"] > 0
        cases = json.loads(options["input"])
        assert [case["time_s"] for case in cases] == [0, 0.25, 0.5, 1, 1.5, 2]
        for case in cases:
            server = servers[case["port"]]
            status, _, ply = _request(server, "/snapshot.ply")
            assert status == 200
            assert case["time_s"] == case["receipt"]["time_s"]
            assert hashlib.sha256(ply).hexdigest() == case["receipt"]["sha256"]
        if timeout:
            raise subprocess.TimeoutExpired(command, options["timeout"])

    monkeypatch.setattr(sys, "argv", ["check_tesla_viewer"])
    monkeypatch.setattr(check_tesla_viewer, "inspection_server", start_server)
    monkeypatch.setattr(check_tesla_viewer, "subprocess", SimpleNamespace(run=browser))
    if timeout:
        with pytest.raises(subprocess.TimeoutExpired):
            check_tesla_viewer.main()
    else:
        check_tesla_viewer.main()
    assert len(servers) == 6
    assert all(server.fileno() == -1 for server in servers.values())
    assert all(not output.parent.exists() for output in outputs)
