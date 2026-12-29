"""One COLMAP command at a time: its log, its limits, and its end.

COLMAP outlives the app unless somebody ends it, so while the app's job worker runs a step it
notes the process beside the database. If the app dies, the next start ends what it left.
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
import threading
import time
from collections.abc import Callable
from pathlib import Path

import psutil

from backend.core.config import get_step_limit_s
from backend.services import job_queue
from backend.services.reconstruction.state import _ERROR_MSG_MAX_CHARS

logger = logging.getLogger(__name__)

MIN_FREE_BYTES = 2 * 1024**3  # the database may be on the same disk, so never fill it
LOW_SPACE = (
    "The run was stopped: less than 2 GB of free space was left. "
    "Free up space, then start it again."
)

# Set while no step runs. The queue runs one GPU job at a time, so one event is enough.
idle = threading.Event()
idle.set()


def check_space(*folders: Path) -> None:
    if any(shutil.disk_usage(folder).free < MIN_FREE_BYTES for folder in folders):
        raise RuntimeError(LOW_SPACE)


def run_step(name: str, argv: list[str], logs: Path, check: Callable[[], None]) -> None:
    """Run one command with its output in ``logs``. Whatever ``check`` raises ends it."""
    check()
    logs.mkdir(parents=True, exist_ok=True)
    log = logs / f"{argv[1]}.log"
    limit = get_step_limit_s()
    # Apart, because older versions print progress to stdout, which would bury the reason.
    with log.open("ab") as err, (logs / f"{argv[1]}.stdout.log").open("ab") as out:
        idle.clear()
        process = note = None
        try:
            started = time.monotonic()
            try:
                process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=err)
            except FileNotFoundError as exc:
                raise RuntimeError(
                    "COLMAP executable not found: colmap. Install COLMAP and ensure it is on PATH "
                    "before starting reconstruction."
                ) from exc
            note = _remember(process.pid)
            while process.poll() is None:
                check()
                if time.monotonic() - started > limit:
                    raise RuntimeError(
                        f"COLMAP {name} was stopped after {limit / 3600:g} hours. To allow more, "
                        "raise reconstruction.colmap_step_timeout_hours in config.yaml."
                    )
                time.sleep(0.05)
        finally:
            if process is not None:
                _end(process)
            if note is not None:
                note.unlink(missing_ok=True)
            idle.set()
    check()
    if process.returncode:
        with log.open("rb") as stream:
            stream.seek(max(0, log.stat().st_size - 4096))
            tail = stream.read().decode(errors="replace")
        raise RuntimeError(_step_failure(name, process.returncode, tail))


def _step_failure(step_name: str, returncode: int, stderr: str) -> str:
    if returncode == -9:
        # SIGKILL: Linux sends it when memory runs out, and COLMAP cannot say so itself.
        return (
            f"The system stopped COLMAP {step_name}, most likely because the computer ran "
            "out of memory. Close other programs or lower COLMAP threads in Settings, "
            "then try again."
        )
    # COLMAP prints its settings first and the reason it stopped last.
    message = f"COLMAP {step_name} failed: "
    return message + stderr[len(message) - _ERROR_MSG_MAX_CHARS:]


def _end(process: subprocess.Popen | psutil.Process) -> None:
    """Does nothing to a child that has already ended."""
    process.terminate()
    try:
        process.wait(timeout=5)
    except (subprocess.TimeoutExpired, psutil.TimeoutExpired):
        process.kill()
        process.wait(timeout=5)


def _record() -> Path:
    return job_queue._lock_path().with_name("colmap-process.json")


def _remember(pid: int) -> Path | None:
    # Only the app's worker: a script's own COLMAP is not the app's to end.
    if job_queue._lock_fh is None:
        return None
    try:
        started = psutil.Process(pid).create_time()
    except psutil.Error:  # it has already finished
        return None
    note = _record()
    note.write_text(json.dumps({"pid": pid, "started": started}), encoding="utf-8")
    return note


def end_leftover() -> None:
    """End the COLMAP a killed app left running. Process IDs are reused, so its start time
    must match too."""
    record = _record()
    try:
        saved = json.loads(record.read_text(encoding="utf-8"))
        process = psutil.Process(saved["pid"])
        if abs(process.create_time() - saved["started"]) < 2:
            logger.warning("Ending COLMAP process %d, left by an app that was killed", process.pid)
            _end(process)
    except (FileNotFoundError, psutil.NoSuchProcess):
        pass
    except (OSError, ValueError, KeyError, TypeError, psutil.Error):
        logger.warning("Could not end a leftover COLMAP process", exc_info=True)
    record.unlink(missing_ok=True)
