"""Building a scene from a saved window as a job. Made-up clips; the solver and the trainer are
stand-ins that leave the files the real ones do."""

# ruff: noqa: F811 - the fixtures are imported, then named as arguments

import io
import json
import subprocess
import sys
import time
from dataclasses import replace
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image
from sqlalchemy.exc import OperationalError

from backend import main
from backend.core.config import get_config
from backend.db.models import JobQueueEntry, TeslaCapture, TeslaDrive, TeslaScene
from backend.db.models import Session as SessionModel
from backend.services import job_queue
from backend.services.ply_io import GaussianCloud, read_3dgs_ply, write_3dgs_ply
from backend.services.splat_backends import ReconstructionCancelled
from backend.services.tesla import (
    inventory,
    measure,
    scene_input,
    scene_job,
    store,
    traffic,
    visual_rig,
)
from backend.services.tesla.sync import Reason
from tests.backend.test_tesla_sessions import local, probe, roots, run_job  # noqa: F401
from tests.backend.test_tesla_window import base, change, film, made, measured, save
from tests.conftest import TestSessionLocal

pytestmark = pytest.mark.integration

REAL_POPEN = subprocess.Popen  # the ``probe`` fixture replaces it with a made-up ffprobe

SCALE = 2.0  # metres per unit
TURN = np.array([[0.0, 0, -1], [0, 1, 0], [1, 0, 0]])  # the car looks along +x
CENTRES = {"000000": np.array([0.0, 0, 0]), "000001": np.array([5.0, 0, 0])}
INSIDE = [(5.9, 0.2, 0.4), (-1.5, 0, 0)]  # 1.8 m ahead of the second pose, 3 m behind the first
OUTSIDE = [(6.4, 0, 0), (5, 0, 0.7), (5, 0.6, 0), (0, -0.4, 0)]  # ahead, beside, road, above


def cloud(points) -> GaussianCloud:
    n = len(points)
    return GaussianCloud(
        means=np.array(points, dtype=np.float32),
        sh0=np.arange(3 * n, dtype=np.float32).reshape(n, 3),
        shN=np.arange(24 * n, dtype=np.float32).reshape(n, 8, 3),
        opacities=np.arange(n, dtype=np.float32),
        scales=np.zeros((n, 3), dtype=np.float32),
        quats=np.tile(np.array([1, 0, 0, 0], dtype=np.float32), (n, 1)),
    )


@pytest.fixture
def solver(monkeypatch, tmp_path):
    """Stand-ins for every slow step. ``at`` runs something when a step is reached."""
    seen = SimpleNamespace(at={}, calls=[], scale=SCALE, reasons=(), background=(0.5, 0.6, 0.7))

    def reach(name):
        seen.calls.append(name)
        seen.at.get(name, lambda: None)()

    def stage(drive, report, evidence, files, out, *, rate_hz=visual_rig.RATE_HZ, cancel):
        reach(f"stage {rate_hz}")
        seen.window = report
        assert {c.clip_id for c in evidence.clips} <= files.keys()
        out.mkdir()
        (out / "private.jpg").write_bytes(b"x")
        rows = [{"sync_id": name, "drive_us": 7 * n} for n, name in enumerate(CENTRES)]
        (out / "source.json").write_text(json.dumps({"moments": rows}))
        inventory._check(cancel)

    def solve(stage_dir, layout, run_dir, *, cancel):
        reach("solve")
        inventory._check(cancel)
        assert layout == "layout"
        small = SimpleNamespace(images={1: 1}, folder=run_dir / "small")
        large = SimpleNamespace(images={1: 1, 2: 2}, folder=run_dir / "large")
        verdict = visual_rig.Verdict(not seen.reasons, seen.reasons, seen.scale, "speed")
        return [small, large], verdict

    def undistort(stage_dir, model_dir, out, *, cancel):
        reach("undistort")
        inventory._check(cancel)
        assert model_dir.name == "large"

    def prepare(solved, model, flat, dense, out, *, cancel):
        reach("prepare")
        inventory._check(cancel)
        sparse = out / "sparse" / "0"
        sparse.mkdir(parents=True)
        side = np.eye(3), np.zeros(3)  # another camera's pose must not clear anything
        poses = {f"front/{name}.jpg": (TURN, -TURN @ c) for name, c in CENTRES.items()}
        poses["back/000002.jpg"] = side
        images = {name: (pose, 1) for name, pose in poses.items()}
        scene_input._write_model(sparse, {1: (10, 10, (9.0, 9, 5, 5))}, images)
        return scene_input.SceneInput(out, len(images), 0, 0, seen.background)

    def train(colmap_dir, output, config, progress, cancel, finished=None):
        progress("training 1/2", 50.0)
        reach("train")
        progress("training 2/2", 60.0)
        seen.config = config
        if cancel.is_set():
            output.write_bytes(b"half")
            raise ReconstructionCancelled("Cancelled by user")
        write_3dgs_ply(output, cloud(INSIDE + OUTSIDE))
        if callable(finished):
            finished(SimpleNamespace(render=render))

    def render(index, held_out):
        reach("draw")
        seen.drawn = index, held_out
        return np.full((60, 80, 3), 0.5, np.float32)

    for name, fake in (
        ("stage", stage),
        ("typical_layout", lambda stage_dir: "layout"),
        ("solve", solve),
        ("undistort", undistort),
    ):
        monkeypatch.setattr(visual_rig, name, fake)
    monkeypatch.setattr(scene_input, "prepare", prepare)
    trainer = SimpleNamespace(is_available=lambda: True, train=train)
    monkeypatch.setattr(scene_job, "METAL_MSPLAT_BACKEND", trainer)
    config = replace(get_config(), data_dir=str(tmp_path / "data"))
    monkeypatch.setattr(scene_job, "get_config", lambda: config)
    gigabytes = SimpleNamespace(total=32 * 10**9)
    monkeypatch.setattr(scene_job.psutil, "virtual_memory", lambda: gigabytes)
    space = SimpleNamespace(free=100 * 1024**3)
    monkeypatch.setattr(scene_job.shutil, "disk_usage", lambda _: space)
    seen.memory, seen.space, seen.trainer, seen.app = gigabytes, space, trainer, config
    seen.root = tmp_path / "data" / "tesla_scenes"
    return seen


@pytest.fixture
def window(local, roots, probe, tmp_path):
    """(session ID, drive digest) with a saved window of a six-camera drive."""
    root = tmp_path / "media" / "TeslaCam"
    film(root, probe, roles=inventory.ROLES)
    session_id, digest = made(local, root)
    measured(local, session_id, digest)
    assert save(local, session_id, digest).status_code == 200
    return session_id, digest


def begin(client, window, options=None, **headers):
    session_id, digest = window
    url = f"{base(session_id)}/drives/{digest}/scene"
    return client.post(url, json=options, headers=headers)


def built(client, window, options=None) -> int:
    started = begin(client, window, options)
    assert started.status_code == 202, started.text
    run_job(started.json()["job_id"])
    return started.json()["scene_id"]


def begin_again(client, window) -> int:
    """Start a scene and end it unbuilt, as a dead app would leave it: the ID of its row."""
    started = begin(client, window).json()
    with TestSessionLocal() as db:
        db.get(JobQueueEntry, started["job_id"]).status = "failed"
        db.commit()
    return started["scene_id"]


def scenes(client, window) -> list[dict]:
    response = client.get(f"{base(window[0])}/scenes")
    assert response.status_code == 200, response.text
    return response.json()["scenes"]


def kept(solver) -> list[str]:
    return sorted(p.name for p in solver.root.rglob("*") if p.is_file())


# ---- a scene ----


def test_a_window_becomes_a_scene_and_nothing_else_is_kept(local, window, solver):
    before = scenes(local, window)
    scene_id = built(local, window)

    (scene,) = scenes(local, window)
    assert before == []
    assert (scene["id"], scene["state"], scene["error"]) == (scene_id, "complete", None)
    assert (scene["start_us"], scene["end_us"]) == (0, 4_000_000)
    assert (scene["pictures"], scene["gaussian_count"]) == (3, len(OUTSIDE))
    assert (scene["step"], scene["progress_pct"]) == (None, 100)
    slow = ["stage 4", "solve", "undistort", "stage 8", "prepare", "train", "draw"]
    assert solver.calls == slow
    assert solver.config == replace(scene_job.TRAINING, background_color=solver.background)

    assert kept(solver) == ["scene.jpg", "scene.json", "scene.ply"]
    assert solver.root.stat().st_mode & 0o077 == 0
    (ply,) = solver.root.rglob("scene.ply")
    left, all_of = read_3dgs_ply(ply), cloud(INSIDE + OUTSIDE)
    for name in ("means", "sh0", "shN", "opacities", "scales", "quats"):
        np.testing.assert_array_equal(getattr(left, name), getattr(all_of, name)[len(INSIDE) :])
    about = json.loads(ply.with_name("scene.json").read_text())
    assert (about["metres_per_unit"], about["background"]) == (SCALE, [0.5, 0.6, 0.7])
    assert [pose["drive_us"] for pose in about["front_camera"]] == [0, 7]
    np.testing.assert_allclose(about["front_camera"][1]["rotation"], TURN, atol=1e-9)


def test_a_scene_has_a_picture_from_the_front_camera_in_the_middle_of_the_drive(
    local, window, solver
):
    scene_id = built(local, window)
    # The trainer counts by name: back/000002, front/000000, front/000001.
    assert solver.drawn == (2, False)
    (scene,) = scenes(local, window)
    assert scene["picture"] == f"{base(window[0])}/scenes/{scene_id}/picture"
    answer = local.get(scene["picture"])
    assert (answer.status_code, answer.headers["content-type"]) == (200, "image/jpeg")
    assert "no-store" in answer.headers["cache-control"]
    with Image.open(io.BytesIO(answer.content)) as drawn:
        assert (drawn.size, drawn.getpixel((40, 30))) == ((80, 60), (128, 128, 128))

    # Scenes built before there were pictures.
    next(solver.root.rglob("scene.jpg")).unlink()
    assert scenes(local, window)[0]["picture"] is None
    assert local.get(scene["picture"]).status_code == 404


def test_a_scene_is_kept_when_its_picture_cannot_be_drawn(local, window, solver, caplog):
    def fail():
        raise RuntimeError("51.5007, -0.1246")

    solver.at["draw"] = fail
    built(local, window)
    (scene,) = scenes(local, window)
    assert (scene["state"], scene["picture"]) == ("complete", None)
    assert kept(solver) == ["scene.json", "scene.ply"]
    assert "Could not draw a picture" in caplog.text
    assert "51.5007" not in caplog.text


@pytest.mark.parametrize("weights", [True, False])
def test_moving_cars_are_taken_out_first_where_the_detector_is_installed(
    local, window, solver, monkeypatch, weights
):
    asked = []

    def load(folder):
        asked.append(folder)
        return "detector" if weights else None

    def remove(net, pictures, flat, solved, dense, work, config, train, *, cancel):
        assert (net, cancel()) == ("detector", False)
        assert [p.name for p in (pictures, flat, solved, dense)] == [
            "input",
            "flat",
            "stage",
            "dense",
        ]
        solver.calls.append("remove")
        train(pictures, work.with_suffix(".ply"), replace(config, iterations=5), "finished")
        assert solver.config.iterations == 5
        with TestSessionLocal() as db:
            (row,) = db.query(TeslaScene)
            assert (row.step, 32 <= row.progress_pct < 40) == ("taking out moving cars", True)
        return 17

    monkeypatch.setattr(traffic, "load", load)
    monkeypatch.setattr(traffic, "remove", remove)
    built(local, window)
    (scene,) = scenes(local, window)
    assert (scene["state"], scene["pictures"]) == ("complete", 3)
    assert asked == [solver.root.parent / "models"]
    assert solver.calls[5:] == [*(["remove", "train"] if weights else []), "train", "draw"]
    assert solver.config == replace(scene_job.TRAINING, background_color=solver.background)
    stored = next(solver.root.rglob("scene.json"))
    about = json.loads(stored.read_text())
    assert about["pictures_without_moving_cars"] == (17 if weights else None)
    url = f"{base(window[0])}/scenes/{scene['id']}/view"
    assert local.get(url).json()["pictures_without_moving_cars"] == (17 if weights else None)

    del about["pictures_without_moving_cars"]  # a scene built before cars could be taken out
    stored.write_text(json.dumps(about))
    assert local.get(url).json()["pictures_without_moving_cars"] is None


@pytest.mark.parametrize("wanted", [True, False])
def test_moving_cars_stay_when_asked_to(local, window, solver, monkeypatch, wanted):
    monkeypatch.setattr(traffic, "load", lambda folder: "detector")
    monkeypatch.setattr(traffic, "remove", lambda *args, **kwargs: 17)
    built(local, window, {"take_out_moving_cars": wanted})
    about = json.loads(next(solver.root.rglob("scene.json")).read_text())
    assert about["pictures_without_moving_cars"] == (17 if wanted else None)


def test_without_a_scale_or_a_bright_sky_nothing_is_cleared_and_the_background_is_black(
    local, window, solver
):
    solver.scale, solver.background = None, None
    built(local, window)
    assert scenes(local, window)[0]["gaussian_count"] == len(INSIDE + OUTSIDE)
    assert solver.config.background_color == (0.0, 0.0, 0.0)


def test_the_pictures_are_gone_before_the_scene_reads_as_complete(
    local, window, solver, monkeypatch
):
    seen = []
    real = scene_job.shutil.rmtree

    def look(path, **kwargs):
        seen.append((path.name, scenes(local, window)[0]["state"]))
        real(path, **kwargs)

    monkeypatch.setattr(scene_job.shutil, "rmtree", look)
    built(local, window)
    assert seen == [("work", "running")]


def test_the_answers_hold_no_folder(local, window, solver):
    built(local, window)
    with TestSessionLocal() as db:
        folder = db.query(TeslaScene).one().folder
    assert folder not in local.get(f"{base(window[0])}/scenes").text


# ---- starting ----


def test_a_scene_takes_the_gpu_and_one_is_built_at_a_time(local, window, solver):
    assert job_queue.TESLA_SCENE in job_queue.GPU_JOB_TYPES
    first = begin(local, window)
    again = begin(local, window)
    assert (first.status_code, again.status_code) == (202, 409)
    assert again.json()["detail"] == scene_job.BUSY
    assert len(scenes(local, window)) == 1
    run_job(first.json()["job_id"])
    assert begin(local, window).status_code == 202


def test_another_site_cannot_start_one(local, window, solver):
    assert begin(local, window, origin="https://elsewhere.example").status_code == 403


@pytest.mark.parametrize(
    ("break_it", "why"),
    [
        (lambda s: setattr(s.trainer, "is_available", lambda: False), scene_job.NOT_THIS_COMPUTER),
        (lambda s: setattr(s.memory, "total", 8 * 10**9), scene_job.NO_MEMORY),
        (lambda s: setattr(s.space, "free", 10**9), scene_job.NO_SPACE),
    ],
)
def test_a_computer_that_cannot_is_told_before_and_during(local, window, solver, break_it, why):
    waiting = begin(local, window).json()["job_id"]
    break_it(solver)
    run_job(waiting)
    (scene,) = scenes(local, window)
    assert (scene["state"], scene["error"], solver.calls) == ("failed", why, [])
    refused = begin(local, window)
    assert (refused.status_code, refused.json()["detail"]) == (409, why)


def test_a_window_that_cannot_be_used_is_refused_at_once(
    local, roots, probe, tmp_path, solver, monkeypatch
):
    root = tmp_path / "media" / "TeslaCam"
    film(root, probe)
    session_id, digest = made(local, root)
    drive = session_id, digest

    def why():
        refused = begin(local, drive)
        assert refused.status_code == 409
        return refused.json()["detail"]

    assert why() == scene_job.NO_WINDOW
    measured(local, session_id, digest)
    assert why() == scene_job.NO_WINDOW
    save(local, session_id, digest)
    assert why() == scene_job.MISSING_CAMERA.format("left pillar, right pillar")
    monkeypatch.setattr(scene_job, "MAX_WINDOW_US", 3_999_999)
    assert why() == scene_job.TOO_LONG
    change(session_id, digest, window_measurement="0" * 64)
    assert why() == scene_job.STALE
    assert scenes(local, drive) == []


def test_the_timing_says_how_long_a_scene_can_be(local, window, solver, monkeypatch):
    monkeypatch.setattr(scene_job, "MAX_WINDOW_US", 12_000_000)
    timing = local.get(f"{base(window[0])}/drives/{window[1]}/timing").json()
    assert (timing["max_scene_us"], timing["max_window_us"]) == (12_000_000, 300_000_000)


def test_the_longest_window_is_what_the_solver_takes():
    assert scene_job.MAX_WINDOW_US == 30_000_000


# ---- not finishing ----


def test_a_refused_solve_says_why_and_leaves_nothing(local, window, solver):
    solver.reasons = (Reason("no_parallax", "Not far enough apart."),)
    built(local, window)
    (scene,) = scenes(local, window)
    assert (scene["state"], scene["error"]) == ("failed", "Not far enough apart.")
    assert scene["gaussian_count"] is None
    assert kept(solver) == []


def test_an_unexpected_error_names_the_step_and_not_the_text(local, window, solver):
    def fail():
        raise RuntimeError("/Users/someone/private/clip.mp4")

    solver.at["solve"] = fail
    built(local, window)
    (scene,) = scenes(local, window)
    assert scene["state"] == "failed"
    assert "following the car (RuntimeError)" in scene["error"]
    assert "private" not in scene["error"]
    assert kept(solver) == []


def test_a_scene_with_nothing_in_it_is_not_kept(local, window, solver, monkeypatch):
    monkeypatch.setattr(scene_job, "CAR", np.array([(-1e3, 1e3)] * 3))
    built(local, window)
    (scene,) = scenes(local, window)
    assert scene["state"] == "failed" and "empty" in scene["error"]


@pytest.mark.parametrize("moment", ["train", "saving"])
def test_cancelling_keeps_the_earlier_scene_and_nothing_of_this_one(
    local, window, solver, monkeypatch, moment
):
    earlier = built(local, window)
    files = {p: p.read_bytes() for p in solver.root.rglob("*") if p.is_file()}
    started = begin(local, window).json()

    def cancel():
        assert local.post(f"/jobs/queue/{started['job_id']}/cancel").status_code == 200

    if moment == "train":
        solver.at["train"] = cancel
    else:
        real = scene_job._save

        def cancelled_just_before(*args):
            cancel()
            return real(*args)

        monkeypatch.setattr(scene_job, "_save", cancelled_just_before)
    run_job(started["job_id"])

    newest, oldest = scenes(local, window)
    assert (newest["state"], newest["gaussian_count"]) == ("cancelled", None)
    assert (oldest["id"], oldest["state"]) == (earlier, "complete")
    assert {p: p.read_bytes() for p in solver.root.rglob("*") if p.is_file()} == files


SLOW = ["stage 4", "solve", "undistort", "stage 8", "prepare", "train"]


def files_under(folder) -> dict:
    return {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()}


def fill_disk(solver):
    solver.space.free = 10**9


@pytest.mark.parametrize("step", SLOW)
@pytest.mark.parametrize("how", ["cancel", "full disk", "error"])
def test_a_build_ends_at_any_step_and_the_earlier_scene_still_opens(
    local, window, solver, tmp_path, step, how
):
    earlier = built(local, window)
    files, recordings = files_under(solver.root), files_under(tmp_path / "media")
    started = begin(local, window).json()
    solver.calls.clear()

    def end():
        if how == "cancel":
            assert local.post(f"/jobs/queue/{started['job_id']}/cancel").status_code == 200
        elif how == "full disk":
            fill_disk(solver)
        else:
            raise RuntimeError("private")

    solver.at[step] = end
    run_job(started["job_id"])

    newest = scenes(local, window)[0]
    assert newest["state"] == ("cancelled" if how == "cancel" else "failed")
    if how == "full disk":
        assert newest["error"] == scene_job.LOW_SPACE
    assert solver.calls == SLOW[: SLOW.index(step) + 1]
    assert files_under(solver.root) == files
    assert files_under(tmp_path / "media") == recordings
    assert opened(local, window, earlier, "splat").status_code == 200


def test_a_build_needs_less_free_space_to_go_on_than_to_start(local, window, solver):
    solver.at["solve"] = lambda: setattr(solver.space, "free", scene_job.MIN_FREE_BYTES - 1)
    built(local, window)
    assert scenes(local, window)[0]["state"] == "complete"


@pytest.mark.parametrize("what", ["database", "disk probe", "empty"])
def test_a_scene_that_cannot_be_saved_leaves_the_earlier_one(
    local, window, solver, monkeypatch, what
):
    earlier = built(local, window)
    files = files_under(solver.root)
    real = scene_job._save

    def no_commit(db, *args):
        def fail():
            raise OperationalError("commit", {}, Exception("disk I/O error"))

        with monkeypatch.context() as m:
            m.setattr(db, "commit", fail)
            return real(db, *args)

    def no_probe(_):
        raise OSError("private")

    if what == "database":
        monkeypatch.setattr(scene_job, "_save", no_commit)
    elif what == "disk probe":
        solver.at["solve"] = lambda: monkeypatch.setattr(scene_job.shutil, "disk_usage", no_probe)
    else:
        monkeypatch.setattr(scene_job, "CAR", np.array([(-1e3, 1e3)] * 3))
    built(local, window)

    newest = scenes(local, window)[0]
    assert (newest["state"], newest["gaussian_count"]) == ("failed", None)
    assert "private" not in newest["error"]
    assert files_under(solver.root) == files
    assert opened(local, window, earlier, "splat").status_code == 200


def wait_for(done):
    deadline = time.monotonic() + 20
    while not done():
        assert time.monotonic() < deadline
        time.sleep(0.02)


@pytest.mark.parametrize("why", ["app stops", "disk fills"])
def test_a_running_solver_is_ended_when_the_app_stops_or_the_disk_fills(
    local, window, solver, monkeypatch, tmp_path, why
):
    children = []

    def remember(*args, **kwargs):
        children.append(REAL_POPEN(*args, **kwargs))
        return children[-1]

    def solve(stage_dir, layout, run_dir, *, cancel):
        run_dir.mkdir()
        argv = [sys.executable, "-c", "import time; time.sleep(60)"]
        with monkeypatch.context() as m:
            m.setattr(subprocess, "Popen", remember)
            visual_rig._step("bundle adjustment", argv, run_dir, cancel)

    monkeypatch.setattr(visual_rig, "solve", solve)
    started = begin(local, window).json()
    job_id = started["job_id"]
    assert job_queue.start_worker()
    try:
        wait_for(lambda: children)
        if why == "disk fills":
            fill_disk(solver)
            wait_for(lambda: job_id not in job_queue.executing_job_ids())
    finally:
        job_queue.shutdown_worker()

    assert job_id not in job_queue.executing_job_ids()
    assert children[0].poll() is not None
    assert kept(solver) == []
    (scene,) = scenes(local, window)
    if why == "app stops":
        assert scene["state"] == "interrupted"
        assert scene["error"] == "The app stopped during the build. Start it again."
    else:
        assert (scene["state"], scene["error"]) == ("failed", scene_job.LOW_SPACE)


def test_a_measurement_changed_since_is_refused_by_the_job(local, window, solver):
    started = begin(local, window).json()
    with TestSessionLocal() as db:
        db.query(TeslaScene).update({"window_digest": "0" * 64})
        db.commit()
    run_job(started["job_id"])
    assert scenes(local, window)[0]["error"] == scene_job.STALE
    assert solver.calls == []


def test_the_window_it_was_started_with_is_the_one_built(local, window, solver):
    started = begin(local, window).json()
    assert save(local, *window, start_us=500_000).status_code == 200
    run_job(started["job_id"])
    assert (solver.window.start_us, solver.window.end_us) == (0, 4_000_000)
    assert scenes(local, window)[0]["state"] == "complete"


def test_a_restart_ends_the_build_and_removes_what_it_left(local, window, solver):
    earlier = built(local, window)
    files = files_under(solver.root)
    started = begin(local, window).json()
    with TestSessionLocal() as db:
        db.get(JobQueueEntry, started["job_id"]).status = "running"
        db.commit()
        folder = db.get(TeslaScene, started["scene_id"]).folder
    left = solver.root / str(window[0]) / folder
    (left / "work" / "stage").mkdir(parents=True)
    (left / "work" / "stage" / "private.jpg").write_bytes(b"x")
    (left / "scene.ply").write_bytes(b"moved, but the app died before saving it")
    job_queue.claim_stale_jobs()

    assert files_under(solver.root) == files
    newest, oldest = scenes(local, window)
    assert (newest["state"], oldest["id"]) == ("interrupted", earlier)
    with TestSessionLocal() as db:
        assert db.get(JobQueueEntry, started["job_id"]).status == "failed"  # not queued again


def test_a_missing_drive_is_the_explanation(local, window, solver, tmp_path):
    started = begin(local, window).json()
    (tmp_path / "media" / "TeslaCam").rename(tmp_path / "unplugged")
    run_job(started["job_id"])
    (scene,) = scenes(local, window)
    assert scene["state"] == "failed" and "connect" in scene["error"].lower()
    assert str(tmp_path) not in scene["error"]


def test_a_drive_pulled_part_way_through_is_the_explanation(local, window, solver, tmp_path):
    def pull():
        (tmp_path / "media" / "TeslaCam").rename(tmp_path / "unplugged")
        raise inventory.CaptureError("A clip changed.")

    solver.at["stage 8"] = pull
    built(local, window)
    (scene,) = scenes(local, window)
    assert scene["error"] == store.NOT_CONNECTED
    assert kept(solver) == []


def test_a_folder_no_longer_allowed_is_not_read(local, window, solver, monkeypatch):
    started = begin(local, window).json()
    monkeypatch.setattr(store, "get_tesla_config", lambda: {"media_roots": []})
    run_job(started["job_id"])
    assert scenes(local, window)[0]["error"] == store.NO_ROOTS
    assert solver.calls == []


# ---- opening a finished scene ----


def opened(client, window, scene_id, what):
    return client.get(f"/sessions/{window[0]}/tesla/scenes/{scene_id}/{what}")


def test_a_finished_scene_can_be_opened_along_the_front_cameras_path(local, window, solver):
    built(local, window)
    (scene,) = scenes(local, window)
    found = opened(local, window, scene["id"], "view")
    assert found.status_code == 200 and "no-store" in found.headers["cache-control"]
    about = found.json()
    assert about["background"] == [0.5, 0.6, 0.7]
    assert [c["t_us"] for c in about["cameras"]] == [0, 7]
    np.testing.assert_allclose(
        [c["position"] for c in about["cameras"]], list(CENTRES.values()), atol=1e-9
    )
    for camera in about["cameras"]:  # it looks along +x, and the scene's y points down
        np.testing.assert_allclose(camera["forward"], [1, 0, 0], atol=1e-9)
        np.testing.assert_allclose(camera["up"], [0, -1, 0], atol=1e-9)

    splat = opened(local, window, scene["id"], "splat")
    assert splat.status_code == 200 and "no-store" in splat.headers["cache-control"]
    (path,) = solver.root.rglob("scene.ply")
    assert splat.content == path.read_bytes()
    assert path.parent.name not in str(splat.headers) + found.text


def test_only_a_finished_scene_of_its_own_session_opens(local, window, solver):
    built(local, window)
    (scene,) = scenes(local, window)
    started = begin(local, window).json()  # not finished
    with TestSessionLocal() as db:
        other = SessionModel(name="Other", source="tesla", photo_count=0, usable_count=0)
        other.tesla_capture = TeslaCapture(
            selection_json=db.query(TeslaCapture).one().selection_json
        )
        db.add(other)
        db.commit()
        other_id = other.id
    for what in ("view", "splat", "picture"):
        assert opened(local, window, scene["id"], what).status_code == 200
        assert opened(local, window, started["scene_id"], what).status_code == 404
        assert opened(local, window, 999, what).status_code == 404
        assert opened(local, (other_id,), scene["id"], what).status_code == 404
    run_job(started["job_id"])
    next(solver.root.rglob("scene.ply")).unlink()
    states = {opened(local, window, s["id"], "splat").status_code for s in scenes(local, window)}
    assert states == {200, 404}


def test_the_timing_says_whether_a_scene_can_be_built(local, window, solver):
    def answer():
        return local.get(f"/sessions/{window[0]}/tesla/drives/{window[1]}/timing").json()

    def blocker():
        return answer()["scene_blocker"]

    assert blocker() is None
    assert answer()["moving_cars_blocker"] == traffic.MISSING
    models = solver.root.parent / "models"
    models.mkdir()
    (models / traffic.WEIGHTS).write_bytes(b"another file")
    assert answer()["moving_cars_blocker"] == traffic.WRONG
    solver.space.free = 0
    assert blocker() == scene_job.NO_SPACE
    assert answer()["window_blocker"] is None  # the part is fine, this computer is not
    assert answer()["moving_cars_blocker"] is None  # one reason is enough
    with TestSessionLocal() as db:
        db.query(TeslaDrive).update({"window_report": None, "window_digest": None})
        db.commit()
    assert blocker() == scene_job.NO_WINDOW == answer()["window_blocker"]


def test_a_window_saved_with_the_dashsplat_answer_has_to_be_saved_again(local, window, solver):
    # Its digest no longer matches what the build works out, so say so before Build is pressed.
    session_id, digest = window
    with TestSessionLocal() as db:
        row = db.get(TeslaDrive, (session_id, digest))
        report = json.loads(measure._unpack(row.window_report, 10**8))
        report["eligibility"].insert(0, {"solver": "dashsplat", "eligible": True, "reasons": []})
        row.window_report = measure._pack(json.dumps(report).encode())
        db.commit()

    def timing():
        return local.get(f"{base(session_id)}/drives/{digest}/timing").json()

    assert timing()["window"]["measurement_current"] is False
    assert timing()["scene_blocker"] == scene_job.STALE
    assert begin(local, window).status_code == 409
    assert save(local, session_id, digest).status_code == 200
    assert timing()["window"]["measurement_current"] and timing()["scene_blocker"] is None


# ---- deleting ----


def test_deleting_the_session_waits_for_the_build_and_takes_the_scene(
    local, window, solver, monkeypatch
):
    from backend.routers import sessions

    monkeypatch.setattr(sessions, "get_config", lambda: solver.app)
    built(local, window)
    started = begin(local, window).json()
    refused = local.delete(f"/sessions/{window[0]}")
    assert refused.status_code == 409 and "scene" in refused.text
    run_job(started["job_id"])
    assert len(kept(solver)) == 6  # three files each
    other = solver.root / "999" / "a" / "scene.ply"
    other.parent.mkdir(parents=True)
    other.write_bytes(b"another session's")

    assert local.delete(f"/sessions/{window[0]}").status_code == 200
    assert kept(solver) == ["scene.ply"] and other.exists()
    # A later session can get its number, and would show its builds.
    assert local.get("/jobs/queue").json() == []
    with TestSessionLocal() as db:
        assert db.query(TeslaScene).count() == db.query(TeslaDrive).count() == 0


@pytest.mark.parametrize("name", ["", ".", "..", "../..", "../../outside", "absolute", "\0"])
def test_a_restart_removes_nothing_for_a_folder_name_that_is_not_its_own(
    local, window, solver, tmp_path, name
):
    built(local, window)
    files = files_under(solver.root)
    outside = tmp_path / "data" / "outside"
    outside.mkdir()
    (outside / "mine").write_bytes(b"x")
    bad, good = (begin_again(local, window) for _ in range(2))
    with TestSessionLocal() as db:
        db.get(TeslaScene, bad).folder = str(outside) if name == "absolute" else name
        folder = db.get(TeslaScene, good).folder
        db.commit()
    left = solver.root / str(window[0]) / folder / "work"
    left.mkdir(parents=True)
    (left / "private.jpg").write_bytes(b"x")

    job_queue.claim_stale_jobs()

    assert files_under(solver.root) == files
    assert (outside / "mine").is_file()


def remove(client, window, scene_id, **headers):
    return client.delete(f"/sessions/{window[0]}/tesla/scenes/{scene_id}", headers=headers)


def test_one_finished_scene_is_deleted_and_the_others_stay(local, window, solver):
    first, second = built(local, window), built(local, window)
    assert remove(local, window, first).status_code == 200
    assert [s["id"] for s in scenes(local, window)] == [second]
    assert kept(solver) == ["scene.jpg", "scene.json", "scene.ply"]
    assert len(list((solver.root / str(window[0])).iterdir())) == 1
    assert opened(local, window, second, "splat").status_code == 200
    assert remove(local, window, first).status_code == 404


def test_a_scene_whose_files_are_already_gone_can_still_be_deleted(local, window, solver):
    scene_id = built(local, window)
    next(solver.root.rglob("scene.json")).unlink()
    assert remove(local, window, scene_id).status_code == 200
    assert scenes(local, window) == [] and kept(solver) == []


def test_only_a_finished_scene_of_this_session_is_deleted(local, window, solver, monkeypatch):
    finished = built(local, window)
    live = begin(local, window).json()
    refused = remove(local, window, live["scene_id"])
    assert refused.status_code == 409 and "Activity" in refused.json()["detail"]
    assert remove(local, (999,), finished).status_code == 404
    assert remove(local, window, 999).status_code == 404
    assert remove(local, window, finished, origin="https://example.org").status_code == 403
    monkeypatch.setitem(main.pin_lock_config, "enabled", True)
    assert remove(local, window, finished).status_code == 401
    monkeypatch.setitem(main.pin_lock_config, "enabled", False)
    assert local.post(f"/jobs/queue/{live['job_id']}/cancel").status_code == 200
    assert remove(local, window, live["scene_id"]).status_code == 404  # never finished
    assert len(scenes(local, window)) == 2 and len(kept(solver)) == 3


def test_a_file_that_cannot_be_removed_keeps_the_scene_listed(local, window, solver, monkeypatch):
    scene_id = built(local, window)

    def locked(path, *args, **kwargs):
        raise PermissionError(13, "in use", str(path))

    with monkeypatch.context() as patch:
        patch.setattr(scene_job.shutil, "rmtree", locked)
        refused = remove(local, window, scene_id)
    assert refused.status_code == 409 and refused.json()["detail"] == scene_job.NOT_REMOVED
    assert [s["id"] for s in scenes(local, window)] == [scene_id]
    assert opened(local, window, scene_id, "splat").status_code == 200
    assert remove(local, window, scene_id).status_code == 200
    assert scenes(local, window) == [] and kept(solver) == []


def test_a_folder_that_leads_outside_the_scenes_is_left_alone(local, window, solver, tmp_path):
    scene_id = built(local, window)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "other.txt").write_bytes(b"x")
    with TestSessionLocal() as db:
        db.query(TeslaScene).update({"folder": "../../../outside"})
        db.commit()
    assert remove(local, window, scene_id).status_code == 409
    assert (outside / "other.txt").exists() and len(scenes(local, window)) == 1
