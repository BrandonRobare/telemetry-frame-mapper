"""A stand-in for Dashsplat's ``pipeline/run/drive.py``, for tests.

It reports what it was given. With ``FAKE_DASHSPLAT_SLEEP`` set it starts a child of its own, as the
real runner does with its stages, and both wait, so a supervisor has a tree of processes to stop.
"""

import json
import os
import subprocess
import sys
import time

if __name__ == "__main__":
    seconds = float(os.environ.get("FAKE_DASHSPLAT_SLEEP", "0"))
    report = {"argv": sys.argv[1:], "env": dict(os.environ), "pid": os.getpid()}
    if seconds:
        wait = f"import time; time.sleep({seconds})"
        report["child"] = subprocess.Popen([sys.executable, "-c", wait]).pid
    print(json.dumps(report), flush=True)
    time.sleep(seconds)
