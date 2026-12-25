"""Building a scene from a saved window as a job. Made-up clips; the solver and the trainer are
stand-ins that leave the files the real ones do."""

# ruff: noqa: F811 - the fixtures are imported, then named as arguments

import json
from dataclasses import replace
from types import SimpleNamespace

import numpy as np
import pytest

from backend import main
from backend.core.config import get_config
from backend.db.models import JobQueueEntry, TeslaCapture, TeslaDrive, TeslaScene
from backend.db.models import Session as SessionModel
from backend.services import job_queue
from backend.services.ply_io import GaussianCloud, read_3dgs_ply, write_3dgs_ply
from backend.services.splat_backends import ReconstructionCancelled
from backend.services.tesla import inventory, scene_input, scene_job, store, visual_rig
from backend.services.tesla.sync import Reason
from tests.backend.test_tesla_sessions import local, probe, roots, run_job  # noqa: F401
from tests.backend.test_tesla_window import base, change, film, made, measured, save
from tests.conftest import TestSessionLocal

pytestmark = pytest.mark.integration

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

    def solve(stage_dir, layout, run_dir, *, cancel):
        reach("solve")
        assert layout == "layout"
        small = SimpleNamespace(images={1: 1}, folder=run_dir / "small")
        large = SimpleNamespace(images={1: 1, 2: 2}, folder=run_dir / "large")
        verdict = visual_rig.Verdict(not seen.reasons, seen.reasons, seen.scale, "speed")
        return [small, large], verdict

    def undistort(stage_dir, model_dir, out, *, cancel):
        reach("undistort")
        assert model_dir.name == "large"

    def prepare(solved, model, flat, dense, out, *, cancel):
        reach("prepare")
        sparse = out / "sparse" / "0"
        sparse.mkdir(parents=True)
        side = np.eye(3), np.zeros(3)  # another camera's pose must not clear anything
        poses = {f"front/{name}.jpg": (TURN, -TURN @ c) for name, c in CENTRES.items()}
        poses["back/000002.jpg"] = side
        images = {name: (pose, 1) for name, pose in poses.items()}
        scene_input._write_model(sparse, {1: (10, 10, (9.0, 9, 5, 5))}, images)
        return scene_input.SceneInput(out, len(images), 0, 0, seen.background)

    def train(colmap_dir, output, config, progress, cancel):
        progress("training 1/2", 50.0)
        reach("train")
        seen.config = config
        if cancel.is_set():
            output.write_bytes(b"half")
            raise ReconstructionCancelled("Cancelled by user")
        write_3dgs_ply(output, cloud(INSIDE + OUTSIDE))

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


def begin(client, window, **headers):
    session_id, digest = window
    return client.post(f"{base(session_id)}/drives/{digest}/scene", headers=headers)


def built(client, window) -> int:
    started = begin(client, window)
    assert started.status_code == 202, started.text
    run_job(started.json()["job_id"])
    return started.json()["scene_id"]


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
    slow = ["stage 4", "solve", "undistort", "stage 8", "prepare", "train"]
    assert solver.calls == slow
    assert solver.config == replace(scene_job.TRAINING, background_color=solver.background)

    assert kept(solver) == ["scene.json", "scene.ply"]
    assert solver.root.stat().st_mode & 0o077 == 0
    (ply,) = solver.root.rglob("scene.ply")
    left, all_of = read_3dgs_ply(ply), cloud(INSIDE + OUTSIDE)
    for name in ("means", "sh0", "shN", "opacities", "scales", "quats"):
        np.testing.assert_array_equal(getattr(left, name), getattr(all_of, name)[len(INSIDE) :])
    about = json.loads(ply.with_name("scene.json").read_text())
    assert (about["metres_per_unit"], about["background"]) == (SCALE, [0.5, 0.6, 0.7])
    assert [pose["drive_us"] for pose in about["front_camera"]] == [0, 7]
    np.testing.assert_allclose(about["front_camera"][1]["rotation"], TURN, atol=1e-9)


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
    assert why() == scene_job.MISSING_CAMERA.format("left_pillar, right_pillar")
    monkeypatch.setattr(scene_job, "MAX_WINDOW_US", 3_999_999)
    assert why() == scene_job.TOO_LONG
    change(session_id, digest, window_measurement="0" * 64)
    assert why() == scene_job.STALE
    assert scenes(local, drive) == []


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


def test_a_restart_ends_the_build_and_the_next_one_clears_its_pictures(local, window, solver):
    started = begin(local, window).json()
    with TestSessionLocal() as db:
        db.get(JobQueueEntry, started["job_id"]).status = "running"
        db.commit()
        folder = db.query(TeslaScene).one().folder
    left = solver.root / str(window[0]) / folder / "work" / "stage"
    left.mkdir(parents=True)
    (left / "private.jpg").write_bytes(b"x")
    job_queue.claim_stale_jobs()
    (scene,) = scenes(local, window)
    assert scene["state"] == "interrupted" and "scene" not in kept(solver)

    built(local, window)
    assert kept(solver) == ["scene.json", "scene.ply"]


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
    for what in ("view", "splat"):
        assert opened(local, window, scene["id"], what).status_code == 200
        assert opened(local, window, started["scene_id"], what).status_code == 404
        assert opened(local, window, 999, what).status_code == 404
        assert opened(local, (other_id,), scene["id"], what).status_code == 404
    run_job(started["job_id"])
    next(solver.root.rglob("scene.ply")).unlink()
    states = {opened(local, window, s["id"], "splat").status_code for s in scenes(local, window)}
    assert states == {200, 404}


def test_the_timing_says_whether_a_scene_can_be_built(local, window, solver):
    def blocker():
        return local.get(f"/sessions/{window[0]}/tesla/drives/{window[1]}/timing").json()[
            "scene_blocker"
        ]

    assert blocker() is None
    solver.space.free = 0
    assert blocker() == scene_job.NO_SPACE
    with TestSessionLocal() as db:
        db.query(TeslaDrive).update({"window_report": None, "window_digest": None})
        db.commit()
    assert blocker() == scene_job.NO_WINDOW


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
    assert len(kept(solver)) == 4
    other = solver.root / "999" / "a" / "scene.ply"
    other.parent.mkdir(parents=True)
    other.write_bytes(b"another session's")

    assert local.delete(f"/sessions/{window[0]}").status_code == 200
    assert kept(solver) == ["scene.ply"] and other.exists()
    with TestSessionLocal() as db:
        assert db.query(TeslaScene).count() == db.query(TeslaDrive).count() == 0


def remove(client, window, scene_id, **headers):
    return client.delete(f"/sessions/{window[0]}/tesla/scenes/{scene_id}", headers=headers)


def test_one_finished_scene_is_deleted_and_the_others_stay(local, window, solver):
    first, second = built(local, window), built(local, window)
    assert remove(local, window, first).status_code == 200
    assert [s["id"] for s in scenes(local, window)] == [second]
    assert kept(solver) == ["scene.json", "scene.ply"]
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
    assert len(scenes(local, window)) == 2 and len(kept(solver)) == 2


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
