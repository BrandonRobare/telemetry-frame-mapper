"""Convert one local Dashsplat instant and review it on loopback. See docs/tesla/INSPECT.md."""

from __future__ import annotations

import argparse
import hashlib
import json
import stat
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from backend.services.tesla.scene import inspect_scene
from backend.services.tesla.snapshot import SceneReceipt, build_snapshot

_BUILD = Path(__file__).resolve().parents[1] / "frontend" / "dist-tesla"
_HOST = "127.0.0.1"
_CSP = (
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:; "
    "style-src 'unsafe-inline'; connect-src 'self'; img-src data:; "
    "base-uri 'none'; frame-ancestors 'none'"
)


def _is_direct_file(path: Path) -> bool:
    parent = path.parent
    if parent.is_symlink() or (hasattr(parent, "is_junction") and parent.is_junction()):
        return False
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1


def _build_asset(name: str) -> bytes:
    path = _BUILD / name
    if not _is_direct_file(path):
        raise ValueError("Run npm --prefix frontend run build -- --config vite.tesla.config.ts")
    return path.read_bytes()


def _verified_ply(output: Path, receipt: SceneReceipt) -> bytes:
    path = output / "snapshot.ply"
    if receipt.file != path.name or not _is_direct_file(path):
        raise ValueError("Unexpected snapshot path")
    with path.open("rb") as stream:
        payload = stream.read(receipt.size_bytes + 1)
    if len(payload) != receipt.size_bytes or hashlib.sha256(payload).hexdigest() != receipt.sha256:
        raise ValueError("Snapshot differs from the converter receipt")
    return payload


def _manifest(receipt: SceneReceipt) -> bytes:
    # Source filenames, local paths and inventory details stay out of the HTTP API.
    return json.dumps(
        {
            "time_s": receipt.time_s,
            "count": receipt.count,
            "input_count": receipt.input_count,
            "size_bytes": receipt.size_bytes,
            "sha256": receipt.sha256,
            "bounds": receipt.bounds,
            "cameras": receipt.cameras,
            "excluded_layers": receipt.excluded_layers,
            "missing_ground_atlas": receipt.missing_ground_atlas,
        },
        allow_nan=False,
        separators=(",", ":"),
    ).encode()


def inspection_server(
    root: Path, time_s: float, output: Path
) -> tuple[ThreadingHTTPServer, SceneReceipt]:
    """Pin reviewed bytes once. Requests never resolve paths or revisit source files."""
    assets = {
        "/": ("text/html; charset=utf-8", _build_asset("tesla.html")),
        "/inspect.js": ("text/javascript; charset=utf-8", _build_asset("inspect.js")),
    }
    receipt = build_snapshot(inspect_scene(root), time_s, output)
    assets["/snapshot.ply"] = ("application/octet-stream", _verified_ply(output, receipt))
    assets["/scene.json"] = ("application/json", _manifest(receipt))

    class ReviewHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            host = f"{_HOST}:{self.server.server_port}"
            if (
                self.headers.get("Host") != host
                or self.headers.get("Origin", f"http://{host}") != f"http://{host}"
                or self.headers.get("Sec-Fetch-Site", "none") not in ("none", "same-origin")
            ):
                self.send_error(403)
                return
            if self.path not in assets:
                self.send_error(404)
                return

            media_type, data = assets[self.path]
            self.send_response(200)
            self.send_header("Content-Type", media_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", _CSP)
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: object) -> None:
            pass

    return ThreadingHTTPServer((_HOST, 0), ReviewHandler), receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path, help="Physical Dashsplat release directory")
    parser.add_argument("--time", type=float, required=True, help="Front camera time in seconds")
    parser.add_argument("--output", type=Path, required=True, help="New snapshot directory")
    args = parser.parse_args()
    try:
        server, receipt = inspection_server(args.root, args.time, args.output)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    with server:
        print(f"{receipt.count} splats · SHA-256 {receipt.sha256}")
        print(f"Open http://{_HOST}:{server.server_port}/ · Ctrl+C to stop", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
