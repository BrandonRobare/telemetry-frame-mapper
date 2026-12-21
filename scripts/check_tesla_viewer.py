"""Render the synthetic TeslaCam fixture in Chromium. No footage or private scene is used."""

from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
import threading
from contextlib import ExitStack
from pathlib import Path

from scripts.inspect_tesla_scene import inspection_server
from tests.backend.test_tesla_scene import build_scene

_CHECK = Path(__file__).resolve().parents[1] / "e2e" / "check-tesla-viewer.mjs"


def main() -> None:
    argparse.ArgumentParser(description=__doc__).parse_args()
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        source = build_scene(Path(temp))
        cases = []
        for time_s in (0, 0.25, 0.5, 1, 1.5, 2):
            output = Path(temp) / f"snapshot-{time_s}"
            server, _ = inspection_server(source, time_s, output)
            stack.enter_context(server)
            thread = threading.Thread(target=server.serve_forever, args=(0.05,))
            thread.start()
            stack.callback(thread.join)
            stack.callback(server.shutdown)
            cases.append(
                {
                    "port": server.server_port,
                    "time_s": time_s,
                    "receipt": json.loads((output / "receipt.json").read_bytes()),
                }
            )

        subprocess.run(
            ["node", str(_CHECK)], input=json.dumps(cases), text=True, check=True, timeout=120
        )

    print("Synthetic viewer checks passed. Private scene comparison remains open.")


if __name__ == "__main__":
    main()
