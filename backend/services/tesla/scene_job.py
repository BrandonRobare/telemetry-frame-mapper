"""Build a 3D scene from a drive's saved window, as one job.

Everything is made in ``data_dir/tesla_scenes/<session>/<attempt>/work``, which is always removed.
What stays is ``scene.ply``, ``scene.json`` and, if it could be drawn, ``scene.jpg``, and only of
an attempt that finished. They are private: the pictures show places, and the poses are the route's
shape. They are served only through their own session, and no message holds a location.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import shutil
import threading
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import psutil
from sqlalchemy.orm import Session as DBSession

from backend.core.config import get_config
from backend.core.paths import confine_path
from backend.db.models import JobQueueEntry, TeslaCapture, TeslaDrive, TeslaScene
from backend.services import colmap_process
from backend.services.colmap_io import qvec_to_rotmat, read_images_bin
from backend.services.job_queue import (
    LIVE_JOB_STATUSES,
    ORPHANED_BY_RESTART,
    TESLA_SCENE,
    JobNonRetryableError,
    register_handler,
)
from backend.services.ply_io import read_3dgs_ply, write_3dgs_ply
from backend.services.splat_backends import (
    METAL_MSPLAT_BACKEND,
    ReconstructionCancelled,
    TrainerConfig,
)
from backend.services.splat_backends.metal_msplat import save_picture
from backend.services.tesla import (
    inventory,
    measure,
    scene_input,
    store,
    sync,
    traffic,
    visual_rig,
)

logger = logging.getLogger(__name__)

MAX_WINDOW_US = int(visual_rig.MAX_MOMENTS * 1e6 / scene_input.PICTURE_RATE_HZ)
MIN_FREE_BYTES = 10 * 1024**3
# Lower: the build itself takes some of what it started with.
MIN_FREE_WHILE_BUILDING = colmap_process.MIN_FREE_BYTES
MIN_MEMORY_BYTES = 16 * 10**9
TRAINING = TrainerConfig(
    iterations=20_000,
    sh_degree=2,
    downscale_factor=1,  # the pictures are already at half size
    max_gaussians=4_500_000,  # the trainer stops adding at a third of this
    refine_start_iter=500,
    refine_stop_iter=10_000,
    densify_grad_threshold=0.00015,
)

# Metres right of, below and ahead of the front camera that the car itself fills. The road is
# further below, and nothing else can have been there.
CAR = np.array([(-1.15, 1.15), (-0.6, 0.95), (-3.5, 2.5)])

BUSY = "A scene is already being built for this session."
NO_WINDOW = "Save a time window of this drive first."
STALE = "The saved window is out of date. Save it again."
TOO_LONG = f"Choose a window of at most {MAX_WINDOW_US // 1_000_000} seconds for a scene."
MISSING_CAMERA = "A scene needs all six cameras. This window has no file of: {}."
NOT_THIS_COMPUTER = "Scenes can only be built on a Mac with Apple silicon and msplat installed."
NO_MEMORY = "This computer has too little memory to build a scene. It needs 16 GB."
NO_SPACE = "There is too little free space to build a scene. Free up at least 10 GB."
LOW_SPACE = "The build was stopped: less than 2 GB of free space was left."
STILL_BUILDING = "This scene is not finished. Cancel its build in Activity first."
NOT_REMOVED = "The scene's files could not be removed. Close what is using them and try again."

Progress = Callable[[str, float], None]


class Refused(ValueError):
    """Why a scene cannot be built or deleted. The message says what to do."""


def _root() -> Path:
    return Path(get_config().data_dir).resolve() / "tesla_scenes"


def detector_folder() -> Path:
    return Path(get_config().data_dir) / "models"


def check_computer() -> None:
    if not METAL_MSPLAT_BACKEND.is_available():
        raise Refused(NOT_THIS_COMPUTER)
    if psutil.virtual_memory().total < MIN_MEMORY_BYTES:
        raise Refused(NO_MEMORY)
    data = Path(get_config().data_dir)
    data.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(data).free < MIN_FREE_BYTES:
        raise Refused(NO_SPACE)


# ---- starting ----


def check_window(row: TeslaDrive | None) -> dict:
    """The drive's saved window, if a scene can be built from it on some computer."""
    window = measure.read_window(row)
    if window is None:
        raise Refused(NO_WINDOW)
    if not window["measurement_current"]:
        raise Refused(STALE)
    if window["end_us"] - window["start_us"] > MAX_WINDOW_US:
        raise Refused(TOO_LONG)
    has = {camera["role"] for camera in window["holes"]}
    if missing := [role for role in inventory.ROLES if role not in has]:
        raise Refused(MISSING_CAMERA.format(", ".join(missing).replace("_", " ")))
    answer = next(e for e in window["eligibility"] if e["solver"] == "visual_rig")
    if not answer["eligible"]:
        raise Refused(" ".join(reason["message"] for reason in answer["reasons"]))
    return window


def check(row: TeslaDrive | None) -> dict:
    """The same, and this computer can build it."""
    window = check_window(row)
    check_computer()
    return window


def start(
    db: DBSession, session_id: int, digest: str, *, take_out_moving_cars: bool = True
) -> tuple[int, int]:
    """Queue a scene of the drive's saved window: (scene ID, job ID)."""
    window = check(db.get(TeslaDrive, (session_id, digest)))
    job = JobQueueEntry(job_type=TESLA_SCENE, target_id=session_id)
    db.add(job)
    db.flush()  # takes the write lock, so the read below sees what others committed
    busy = db.query(JobQueueEntry.id).filter(
        JobQueueEntry.job_type == TESLA_SCENE,
        JobQueueEntry.target_id == session_id,
        JobQueueEntry.status.in_(LIVE_JOB_STATUSES),
        JobQueueEntry.id != job.id,
    )
    if busy.first():
        db.rollback()
        raise Refused(BUSY)
    scene = TeslaScene(
        session_id=session_id,
        digest=digest,
        job_id=job.id,
        folder=uuid.uuid4().hex,
        window_start_us=window["start_us"],
        window_end_us=window["end_us"],
        window_digest=window["digest"],
    )
    db.add(scene)
    db.flush()
    job.payload_json = json.dumps(
        {
            "session_id": session_id,
            "scene_id": scene.id,
            "take_out_moving_cars": take_out_moving_cars,
        }
    )
    ids = scene.id, job.id
    db.commit()
    return ids


def state_of(scene: TeslaScene, job: JobQueueEntry | None) -> tuple[str, str | None]:
    """(state of an attempt, why it did not finish). ``job`` is the one that builds it."""
    if scene.gaussian_count is not None:
        return "complete", None
    return store.job_state(job, "build", "interrupted")


def state(db: DBSession, scene: TeslaScene) -> tuple[str, str | None]:
    return state_of(scene, db.get(JobQueueEntry, scene.job_id))


# ---- reading a finished scene ----


def finished(db: DBSession, session_id: int, scene_id: int) -> Path | None:
    """The folder of a finished scene of this session, if its files are still there."""
    scene = db.get(TeslaScene, scene_id)
    if scene is None or scene.session_id != session_id or scene.gaussian_count is None:
        return None
    folder = _root() / str(session_id) / scene.folder
    there = all((folder / name).is_file() for name in ("scene.ply", "scene.json"))
    return folder if there else None


def picture(scene: TeslaScene) -> str | None:
    """The address of a finished scene's picture. Scenes of earlier versions have none."""
    path = _root() / str(scene.session_id) / scene.folder / "scene.jpg"
    if scene.gaussian_count is None or not path.is_file():
        return None
    return f"/sessions/{scene.session_id}/tesla/scenes/{scene.id}/picture"


def view(folder: Path) -> dict:
    """What a viewer needs beside the splats, in the scene's own axes and units."""
    about = json.loads((folder / "scene.json").read_text(encoding="utf-8"))
    cameras = []
    for pose in about["front_camera"]:
        turn = np.array(pose["rotation"])
        cameras.append(
            {
                "t_us": pose["drive_us"],
                "position": (-turn.T @ np.array(pose["translation"])).tolist(),
                "forward": turn[2].tolist(),
                "up": (-turn[1]).tolist(),
            }
        )
    return {
        "background": about["background"],
        # Scenes built before cars could be taken out do not have it.
        "pictures_without_moving_cars": about.get("pictures_without_moving_cars"),
        "cameras": cameras,
    }


def delete(db: DBSession, session_id: int, scene_id: int) -> bool:
    """Delete a finished scene of this session. False if it has no such scene.

    The files go first, so a scene whose files are still there stays listed and can be
    deleted again. Removing the row first would leave them with nothing to delete them by.
    """
    scene = db.get(TeslaScene, scene_id)
    if scene is None or scene.session_id != session_id:
        return False
    status = state(db, scene)[0]
    if status in LIVE_JOB_STATUSES:
        raise Refused(STILL_BUILDING)
    if status != "complete":
        return False
    scenes = _root() / str(session_id)
    try:
        folder = confine_path(scenes / scene.folder, scenes, reject_aliases=True)
        if folder.exists():
            shutil.rmtree(folder)
    except (OSError, ValueError):  # their text names the folder
        raise Refused(NOT_REMOVED) from None
    db.delete(scene)
    db.commit()
    return True


# ---- building ----


@dataclass(frozen=True)
class Built:
    pictures: int
    gaussian_count: int


def clear_path(ply: Path, out: Path, poses: list[tuple], metres_per_unit: float) -> int:
    """Leave out what floats where the car itself drove; how much is left."""
    cloud = read_3dgs_ply(ply)
    inside = np.zeros(len(cloud.means), dtype=bool)
    for rotation, translation in poses:
        at = (cloud.means @ rotation.T + translation) * metres_per_unit
        inside |= ((at > CAR[:, 0]) & (at < CAR[:, 1])).all(axis=1)
    fields = "means", "sh0", "shN", "opacities", "scales", "quats"
    kept = replace(cloud, **{name: getattr(cloud, name)[~inside] for name in fields})
    write_3dgs_ply(out, kept)
    return int((~inside).sum())


def _front_poses(folder: Path) -> dict[str, tuple]:
    """sync ID -> (rotation, translation) of the front camera, from the trainer's own model."""
    return {
        Path(image.name).stem: (qvec_to_rotmat(image.qvec), np.asarray(image.tvec))
        for image in read_images_bin(folder / "sparse" / "0" / "images.bin")
        if image.name.startswith("front/")
    }


def _middle_of_the_drive(folder: Path) -> int:
    """The trainer's number for the front camera's middle picture. It sorts them by name."""
    names = sorted(image.name for image in read_images_bin(folder / "sparse" / "0" / "images.bin"))
    front = [number for number, name in enumerate(names) if name.startswith("front/")]
    return front[len(front) // 2]


def build(
    drive,
    report: sync.SyncReport,
    evidence: sync.Evidence,
    files: Mapping[str, Path],
    work: Path,
    *,
    cancel: threading.Event,
    progress: Progress,
    take_out_moving_cars: bool = True,
) -> Built:
    """Solve, prepare and train one window. Leaves the files to keep in ``work``."""

    def check_space() -> None:
        if shutil.disk_usage(work).free < MIN_FREE_WHILE_BUILDING:
            raise Refused(LOW_SPACE)

    def stop() -> bool:  # asked all through every step, also while a child process runs
        check_space()
        return cancel.is_set()

    def report_step(step: str, percent: float) -> None:  # the trainer only calls this
        check_space()
        progress(step, percent)

    stage, dense, flat = work / "stage", work / "dense", work / "flat"
    report_step("reading the clips", 1)
    visual_rig.stage(drive, report, evidence, files, stage, cancel=stop)
    report_step("following the car", 5)
    layout = visual_rig.typical_layout(stage)
    models, verdict = visual_rig.solve(stage, layout, work / "solve", cancel=stop)
    if not verdict.accepted:
        raise visual_rig.RigRefused(verdict.reasons)
    model = max(models, key=lambda m: len(m.images)).folder
    report_step("preparing the pictures", 25)
    visual_rig.undistort(stage, model, flat, cancel=stop)
    rate = scene_input.PICTURE_RATE_HZ
    visual_rig.stage(drive, report, evidence, files, dense, rate_hz=rate, cancel=stop)
    ready = scene_input.prepare(stage, model, flat, dense, work / "input", cancel=stop)

    trained = work / "trained.ply"
    config = replace(TRAINING, background_color=ready.background or (0.0, 0.0, 0.0))
    without_cars = None  # nobody looked for them
    if take_out_moving_cars and (net := traffic.load(detector_folder())) is not None:
        step = "taking out moving cars"
        report_step(step, 30)

        def train_first(folder, ply, first, finished) -> None:
            def on_step(_: str, percent: float) -> None:  # the trainer counts from 40 to 99
                report_step(step, 32 + (percent - 40) / 10)

            METAL_MSPLAT_BACKEND.train(folder, ply, first, on_step, cancel, finished)

        without_cars = traffic.remove(
            net, ready.folder, flat, stage, dense, work / "first", config, train_first, cancel=stop
        )

    def draw(trainer) -> None:
        try:
            view = trainer.render(_middle_of_the_drive(ready.folder), False)
            save_picture(view, work / "scene.jpg")
        except Exception as exc:  # noqa: BLE001 - the scene is finished, with or without a picture
            logger.warning("Could not draw a picture of a drive's scene (%s)", type(exc).__name__)

    METAL_MSPLAT_BACKEND.train(ready.folder, trained, config, report_step, cancel, draw)

    report_step("saving the scene", 99)
    poses = _front_poses(ready.folder)
    scene = work / "scene.ply"
    if verdict.scale is None:  # without a scale nobody knows how large the car is
        trained.rename(scene)
        count = len(read_3dgs_ply(scene).means)
    else:
        count = clear_path(trained, scene, list(poses.values()), verdict.scale)
    if not count:
        raise Refused("The scene came out empty. Try another window.")
    times = {
        m["sync_id"]: m["drive_us"]
        for m in json.loads((dense / "source.json").read_text(encoding="utf-8"))["moments"]
    }
    about = {
        "schema_version": 1,
        "window_digest": report.digest,
        "metres_per_unit": verdict.scale,
        "background": ready.background,
        "pictures": ready.pictures,
        "pictures_without_moving_cars": without_cars,
        "gaussian_count": count,
        # The front camera (x right, y down, z forward) from the scene, in the scene's units.
        "front_camera": [
            {"drive_us": times[name], "rotation": r.tolist(), "translation": t.tolist()}
            for name, (r, t) in sorted(poses.items())
        ],
    }
    (work / "scene.json").write_text(json.dumps(about), encoding="utf-8")
    inventory._check(stop)
    return Built(ready.pictures, count)


# ---- the job ----


def _inputs(db: DBSession, entry: JobQueueEntry):
    """(scene ID, its folder, selection, drive, report, evidence) of the queued scene."""
    scene = db.get(TeslaScene, json.loads(entry.payload_json)["scene_id"])
    capture = db.get(TeslaCapture, entry.target_id)
    if scene is None or capture is None or scene.job_id != entry.id:
        raise store.MediaError("The session this scene was for is gone.")
    row = db.get(TeslaDrive, (scene.session_id, scene.digest))
    drive = measure.drives(capture).get(scene.digest)
    stored = measure.read_measurement(row)
    if drive is None or stored is None:
        raise store.MediaError("This drive has changed. Measure it and save the window again.")
    times = scene.window_start_us, scene.window_end_us
    report, evidence = measure.compute_window(db, row, stored, drive, *times)
    if report.digest != scene.window_digest:
        raise Refused(STALE)
    selection = store.Selection.from_json(capture.selection_json)
    folder = _root() / str(scene.session_id) / scene.folder
    return scene.id, folder, selection, drive, report, evidence


def _clear_leftovers() -> None:
    """Pictures of a build the app did not live to clean up. Only one build runs at a time."""
    for work in _root().glob("*/*/work"):
        shutil.rmtree(work, ignore_errors=True)


def _clear_unfinished(db: DBSession) -> None:
    """At startup nothing is being built, so an attempt without a scene has only leftovers."""
    for scene in db.query(TeslaScene).filter(TeslaScene.gaussian_count.is_(None)):
        session = _root() / str(scene.session_id)
        try:  # the name comes from the database: only a folder below its session is removed
            folder = confine_path(session / scene.folder, session, reject_aliases=True)
            shutil.rmtree(folder, ignore_errors=True)
        except (OSError, RuntimeError, ValueError):  # their text names the folder
            logger.warning("Left the files of unfinished scene %d: bad folder name", scene.id)


def _save(db: DBSession, job_id: int, scene_id: int, folder: Path, built: Built) -> bool:
    """Keep the files and finish the job together, unless the job was cancelled."""
    for name in ("scene.ply", "scene.json"):
        os.replace(folder / "work" / name, folder / name)
    with contextlib.suppress(OSError):  # it could not always be drawn
        os.replace(folder / "work" / "scene.jpg", folder / "scene.jpg")
    # Before the job reads as complete: the app may be closed the moment it does.
    shutil.rmtree(folder / "work", ignore_errors=True)
    finished = (
        db.query(JobQueueEntry)
        .filter(JobQueueEntry.id == job_id, JobQueueEntry.status == "running")
        .update(
            {"status": "completed", "completed_at": datetime.now(UTC)}, synchronize_session=False
        )
    )
    values = {**vars(built), "step": None, "progress_pct": 100.0}
    stored = finished and (
        db.query(TeslaScene)
        .filter(TeslaScene.id == scene_id, TeslaScene.job_id == job_id)
        .update(values, synchronize_session=False)
    )
    if stored:
        db.commit()
    else:
        db.rollback()
    return bool(stored)


def _run_scene(entry: JobQueueEntry, db: DBSession, cancel: threading.Event) -> None:
    job_id, folder, kept, at = entry.id, None, False, "starting"
    try:
        scene_id, folder, selection, *window = _inputs(db, entry)
        # Queued by an earlier version, it does not say.
        cars = json.loads(entry.payload_json).get("take_out_moving_cars", True)
        db.rollback()  # hold no transaction while working
        check_computer()
        _clear_leftovers()
        _root().mkdir(parents=True, exist_ok=True)
        _root().chmod(0o700)
        (folder / "work").mkdir(parents=True)

        def progress(step: str, percent: float) -> None:
            nonlocal at
            at = step
            db.query(TeslaScene).filter(TeslaScene.id == scene_id).update(
                {"step": step, "progress_pct": percent}, synchronize_session=False
            )
            db.commit()

        store.confirm(selection)
        try:
            files = inventory.resolve_files(selection.root or list(selection.files))
            built = build(
                *(*window, files, folder / "work"),
                cancel=cancel,
                progress=progress,
                take_out_moving_cars=cars,
            )
        except inventory.CaptureError:
            store.confirm(selection)  # a drive pulled part way through is the better explanation
            raise
        kept = _save(db, job_id, scene_id, folder, built)
    except (inventory.InspectionCancelled, ReconstructionCancelled):
        db.rollback()
        status = db.query(JobQueueEntry.status).filter(JobQueueEntry.id == job_id).scalar()
        if status == "running":  # nobody cancelled it: the app is stopping
            raise JobNonRetryableError(ORPHANED_BY_RESTART) from None
        return
    except (
        Refused,
        visual_rig.RigRefused,
        store.MediaError,
        inventory.CaptureError,
        measure.Unreadable,
    ) as exc:
        raise JobNonRetryableError(str(exc)) from None
    except Exception as exc:  # noqa: BLE001 - reported without its text
        # The exception's own text may quote a location, so only its type is kept.
        what = f"The scene could not be built. It failed while {at} ({type(exc).__name__})."
        raise JobNonRetryableError(what) from None
    finally:
        if folder is not None and not kept:
            shutil.rmtree(folder, ignore_errors=True)


register_handler(TESLA_SCENE, _run_scene, recover=_clear_unfinished)
