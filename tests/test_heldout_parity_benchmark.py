from __future__ import annotations

import hashlib
import io
import json
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

from backend.services.splat_backends.base import TrainerConfig
from scripts import _evidence, benchmark_metal_presets, metal_release_gate
from scripts import benchmark_heldout_parity as parity

ROOT = Path(__file__).parents[1]
SCRIPTS = ("benchmark_heldout_parity", "benchmark_metal_presets", "metal_release_gate")


def _bundle(path: Path, run: dict, *, corrupt: bool = False) -> None:
    run = {**run}
    run.setdefault("splat_sha256", hashlib.sha256(b"ply\n").hexdigest())
    files = {
        "run.json": (json.dumps(run, sort_keys=True) + "\n").encode(),
        "splat.ply": b"ply\n",
        "environment.txt": b"platform=test\n",
        "backend.log": b"per-tile overflow\n",
    }
    sums = (
        "\n".join(
            f"{hashlib.sha256(value).hexdigest()}  {name}" for name, value in sorted(files.items())
        )
        + "\n"
    )
    with tarfile.open(path, "w:gz") as archive:
        for name, value in {**files, "SHA256SUMS": sums.encode()}.items():
            info = tarfile.TarInfo(name)
            info.size = len(value)
            archive.addfile(
                info, io.BytesIO(value if not corrupt or name != "splat.ply" else b"bad!")
            )


def test_benchmark_policy_is_exact_and_fingerprinted() -> None:
    config = parity.benchmark_config()

    assert config.iterations == 1250
    assert config.refine_stop_iter == 625
    assert config.eval_every == 0
    assert config.benchmark_heldout_split is True
    assert config.benchmark_test_every == 8
    assert config.background_color == (0.6130, 0.0101, 0.3984)
    assert tuple(parity.POLICY["background_color"]) == parity.EVALUATOR_BACKGROUND
    assert (
        parity.policy_fingerprint()
        == hashlib.sha256(parity._canonical(parity.POLICY).encode("ascii")).hexdigest()
    )


def test_worker_subprocess_uses_module_mode_from_repository_root(tmp_path: Path) -> None:
    command, cwd = parity._worker_command(
        "metal", tmp_path / "colmap", tmp_path / "evidence", tmp_path / "result.json"
    )

    assert command[1:3] == ["-m", "scripts.benchmark_heldout_parity"]
    assert cwd == Path(parity.__file__).parents[1]


def test_export_validation_rejects_nonfinite_gaussians(tmp_path: Path) -> None:
    from backend.services import ply_io

    cloud = ply_io.GaussianCloud(
        means=np.array([[0.0, 0.0, 1.0], [np.nan, 0.0, 2.0]], dtype=np.float32),
        sh0=np.zeros((2, 3), dtype=np.float32),
        shN=np.zeros((2, 3, 3), dtype=np.float32),
        opacities=np.zeros(2, dtype=np.float32),
        scales=np.zeros((2, 3), dtype=np.float32),
        quats=np.array([[1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]], dtype=np.float32),
    )
    output = ply_io.write_3dgs_ply(tmp_path / "invalid.ply", cloud)

    with pytest.raises(RuntimeError, match="1/2 non-finite or invalid Gaussians"):
        parity.validate_exported_splat(output, 2)


def test_fixture_metadata_has_preregistered_split_counts() -> None:
    _, fixture = parity.load_fixture()

    assert fixture["registered_view_count"] == 75
    assert fixture["sparse_point_count"] == 10883
    assert fixture["split"]["heldout_view_count"] == 10
    assert fixture["split"]["train_view_count"] == 65
    assert fixture["split"]["heldout_view_names"] == [
        "DSC00229.JPG",
        "DSC00238.JPG",
        "DSC00247.JPG",
        "DSC00257.JPG",
        "DSC00267.JPG",
        "DSC00277.JPG",
        "DSC00285.JPG",
        "DSC00293.JPG",
        "DSC00301.JPG",
        "DSC00309.JPG",
    ]


def test_committed_sparse_archive_matches_preregistered_model_tree(tmp_path: Path) -> None:
    from backend.services import colmap_io

    root, fixture = parity.load_fixture()
    parity.safe_extract(root / "aukerman-colmap-sparse.tar.gz", tmp_path)
    sparse_model = colmap_io._pick_best_submodel(tmp_path / "sparse")

    assert parity._tree_sha256(sparse_model) == fixture["sparse_model_sha256"]


def test_safe_extract_rejects_traversal(tmp_path: Path) -> None:
    archive = tmp_path / "traversal.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        info = tarfile.TarInfo("../escape")
        info.size = 1
        tar.addfile(info, io.BytesIO(b"x"))

    with pytest.raises(RuntimeError, match="unsafe archive member"):
        parity.safe_extract(archive, tmp_path / "out")


def test_bundle_validation_rejects_checksum_tampering(tmp_path: Path) -> None:
    bundle = tmp_path / "bad.tar.gz"
    _bundle(bundle, {"schema_version": 1}, corrupt=True)

    with pytest.raises(RuntimeError, match="bundle checksum mismatch"):
        parity._read_bundle(bundle, tmp_path / "extracted")


def test_bundle_validation_rejects_absolute_path_metadata(tmp_path: Path) -> None:
    bundle = tmp_path / "absolute.tar.gz"
    _bundle(bundle, {"schema_version": 1, "bad": "/private/location"})

    with pytest.raises(RuntimeError, match="absolute path"):
        parity._read_bundle(bundle, tmp_path / "extracted")


def test_bundle_validation_rejects_run_json_ply_identity_drift(tmp_path: Path) -> None:
    bundle = tmp_path / "wrong-ply-identity.tar.gz"
    _bundle(bundle, {"schema_version": 1, "splat_sha256": "0" * 64})

    with pytest.raises(RuntimeError, match="run.json splat checksum mismatch"):
        parity._read_bundle(bundle, tmp_path / "extracted")


def test_failed_run_checksums_retained_ply(monkeypatch, tmp_path: Path) -> None:
    fixture = {"fixture_id": "fixture", "source_commit": "source"}
    monkeypatch.setattr(parity, "load_fixture", lambda fixture_dir=None: (tmp_path, fixture))
    monkeypatch.setattr(parity, "_source_images", lambda source, commit: tmp_path)
    monkeypatch.setattr(parity, "validate_fixture", lambda *args: (fixture, tmp_path))
    monkeypatch.setattr(parity, "_runtime_metadata", lambda kind: {"kind": kind})
    monkeypatch.setattr(parity, "_git_commit", lambda repository: "commit")

    def fail_worker(command, **kwargs):
        evidence = Path(command[command.index("--output-dir") + 1])
        (evidence / "splat.ply").write_bytes(b"invalid-ply")
        kwargs["stdout"].write("failed\n")
        return SimpleNamespace(returncode=1)

    monkeypatch.setattr(parity.subprocess, "run", fail_worker)
    output = tmp_path / "failed.tar.gz"
    with pytest.raises(RuntimeError, match="evidence bundle"):
        parity.run("metal", tmp_path, output)

    with tarfile.open(output) as archive:
        names = {member.name for member in archive.getmembers()}
        assert "splat.ply" in names
        failure_file = archive.extractfile("failure.json")
        sums_file = archive.extractfile("SHA256SUMS")
        assert failure_file is not None
        assert sums_file is not None
        failure = json.load(failure_file)
        assert failure["splat_sha256"] == hashlib.sha256(b"invalid-ply").hexdigest()
        sums = sums_file.read().decode()
        assert f"{failure['splat_sha256']}  splat.ply" in sums


def test_protocol_metadata_rejects_policy_fixture_and_sync_drift() -> None:
    _, fixture = parity.load_fixture()
    valid = {
        "schema_version": 1,
        "kind": "cuda",
        "fixture": fixture,
        "policy": parity.POLICY,
        "policy_fingerprint": parity.policy_fingerprint(),
        "git_commit": "commit",
        "sync_confirmation": True,
        "gaussian_count": 1,
        "wall_seconds": 1.0,
        "splat_sha256": "a" * 64,
    }
    parity.validate_run_metadata(valid, "cuda", fixture, "commit")
    for key, value in (
        ("sync_confirmation", False),
        ("policy_fingerprint", "bad"),
        ("kind", "metal"),
    ):
        changed = dict(valid)
        changed[key] = value
        with pytest.raises(RuntimeError, match="invalid cuda run metadata"):
            parity.validate_run_metadata(changed, "cuda", fixture, "commit")


def test_worker_syncs_after_train_before_it_reports_result(monkeypatch, tmp_path: Path) -> None:
    backend = SimpleNamespace(is_available=lambda: True)
    order: list[str] = []

    def train(*_args):
        order.append("train")
        (tmp_path / "out" / "splat.ply").parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / "out" / "splat.ply").write_bytes(b"ply")
        return {"gaussian_count": 4}

    backend.train = train
    monkeypatch.setattr(
        "backend.services.splat_backends.get_training_backend", lambda kind: backend
    )
    monkeypatch.setattr(parity, "_sync_target", lambda kind: order.append("sync"))
    monkeypatch.setattr(
        parity,
        "validate_exported_splat",
        lambda path, count: order.append("validate"),
    )

    assert parity.worker("cuda", tmp_path, tmp_path / "out", tmp_path / "result.json") == 0
    assert order == ["train", "sync", "validate"]
    assert json.loads((tmp_path / "result.json").read_text())["sync_confirmation"] is True


def test_compare_verdict_and_count_alert(monkeypatch, tmp_path: Path) -> None:
    _, fixture = parity.load_fixture()
    run = {
        "schema_version": 1,
        "fixture": fixture,
        "policy": parity.POLICY,
        "policy_fingerprint": parity.policy_fingerprint(),
        "git_commit": "commit",
        "sync_confirmation": True,
        "gaussian_count": 10,
        "wall_seconds": 10.0,
    }
    cuda = tmp_path / "cuda.tar.gz"
    metal = tmp_path / "metal.tar.gz"
    _bundle(cuda, {**run, "kind": "cuda"})
    _bundle(metal, {**run, "kind": "metal", "gaussian_count": 25})
    monkeypatch.setattr(parity, "_source_images", lambda source, commit: tmp_path)
    monkeypatch.setattr(parity, "validate_fixture", lambda *args: (fixture, tmp_path))
    monkeypatch.setattr(parity, "_git_commit", lambda path: "commit")
    monkeypatch.setattr(
        "backend.services.splat_backends.get_training_backend",
        lambda kind: SimpleNamespace(is_available=lambda: True),
    )
    rendered = iter(
        [
            [
                {"name": name, "psnr": 20.0, "ssim": 0.9, "render_sha256": "c"}
                for name in fixture["split"]["heldout_view_names"]
            ],
            [
                {"name": name, "psnr": 19.1, "ssim": 0.88, "render_sha256": "m"}
                for name in fixture["split"]["heldout_view_names"]
            ],
        ]
    )
    monkeypatch.setattr(parity, "_render_bundle", lambda *args: next(rendered))

    evidence_dir = tmp_path / "evidence"
    evidence_bundle = tmp_path / "comparison-evidence.tar.gz"
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(scratch))
    result = parity.compare(
        cuda,
        metal,
        tmp_path,
        tmp_path / "comparison.json",
        evidence_dir,
        evidence_bundle,
    )

    assert list(scratch.iterdir()) == [], "extraction directories must be removed"
    assert result["verdict"] == "PASS"
    assert result["count_alert"] is True
    assert result["deltas"] == pytest.approx({"psnr": -0.9, "ssim": -0.02})
    assert result["timing"]["metal_to_cuda_wall_ratio"] == 1.0
    assert result["timing"]["metal_to_cuda_throughput_ratio"] == 1.0
    assert json.loads((tmp_path / "comparison.json").read_text())["verdict"] == "PASS"
    with tarfile.open(evidence_bundle) as archive:
        assert {member.name for member in archive.getmembers()} == {
            "SHA256SUMS",
            "comparison.json",
            "cuda-run.tar.gz",
            "metal-run.tar.gz",
        }


def test_compare_rejects_overlapping_inputs_outputs_and_evidence(tmp_path: Path) -> None:
    cuda = tmp_path / "cuda.tar.gz"
    metal = tmp_path / "metal.tar.gz"
    output = tmp_path / "comparison.json"
    evidence = tmp_path / "evidence"
    bundle = tmp_path / "comparison-evidence.tar.gz"
    cases = [
        (cuda, metal, evidence / "comparison.json", evidence, bundle),
        (cuda, metal, output, evidence, evidence / "comparison.tar.gz"),
        (cuda, metal, output, evidence, output),
        (cuda, metal, cuda, evidence, bundle),
    ]

    for paths in cases:
        with pytest.raises(RuntimeError, match="comparison"):
            parity.validate_compare_paths(*paths)


def test_portable_tar_rejects_self_inclusion(tmp_path: Path) -> None:
    source = tmp_path / "evidence"
    source.mkdir()
    (source / "payload.txt").write_text("payload")

    with pytest.raises(RuntimeError, match="outside its source"):
        parity._portable_tar(source, source / "comparison-evidence.tar.gz")


def test_cuda_config_defaults_and_benchmark_background_are_opt_in() -> None:
    default = TrainerConfig.from_preset({"iterations": 1000})
    benchmark = TrainerConfig.from_preset({**parity.POLICY})

    assert default.benchmark_heldout_split is False
    assert default.background_color is None
    assert benchmark.benchmark_heldout_split is True
    assert benchmark.background_color == (0.6130, 0.0101, 0.3984)


def test_cuda_split_sorts_only_benchmark_views_and_preserves_default_order(tmp_path: Path) -> None:
    from backend.services.splat_backends import cuda_gsplat

    images_dir = tmp_path / "images"
    images_dir.mkdir()
    for name in ("a.JPG", "b.JPG", "c.JPG"):
        Image.new("RGB", (4, 4)).save(images_dir / name)
    camera = SimpleNamespace(model="PINHOLE", params=np.array([4, 4, 2, 2]), width=4, height=4)
    model = SimpleNamespace(
        cameras={1: camera},
        images=[
            SimpleNamespace(name="b.JPG", camera_id=1),
            SimpleNamespace(name="a.JPG", camera_id=1),
            SimpleNamespace(name="c.JPG", camera_id=1),
        ],
    )
    torch = SimpleNamespace(from_numpy=lambda value: value)
    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(cuda_gsplat.colmap_io, "world_to_cam_matrix", lambda image: np.eye(4))
    try:
        default = cuda_gsplat._load_dataset(torch, tmp_path, model, 1)
        benchmark = cuda_gsplat._load_dataset(
            torch, tmp_path, model, 1, benchmark_heldout_split=True, benchmark_test_every=2
        )
    finally:
        monkeypatch.undo()

    assert len(default) == 3  # model order remains the product default
    assert len(benchmark) == 1  # sorted a,b,c; hold out a,c


def test_hardware_workflow_is_manual_branch_gated_and_version_pinned() -> None:
    workflow = (Path(__file__).parents[1] / ".github/workflows/ci.yml").read_text()

    assert "workflow_dispatch:" in workflow
    assert "heldout-parity-metal:" in workflow
    assert "heldout-parity-cuda:" in workflow
    assert workflow.count("github.event_name == 'workflow_dispatch'") >= 3
    assert workflow.count("github.actor == github.repository_owner") == 3
    assert "heldout_parity_approved_sha:" in workflow
    assert workflow.count('test "${GITHUB_SHA}" = "${APPROVED_SHA}"') == 2
    assert workflow.count("refs/heads/wave8/784-cuda-metal-parity") >= 4
    assert "runs-on: [self-hosted, linux, x64, cuda]" in workflow
    assert "torch==2.6.0" in workflow
    assert "gsplat==1.5.3" in workflow
    assert 'version("msplat") == "1.1.4"' in workflow
    assert "gsplat.rasterization(**kwargs)" in workflow
    # gsplat has no top-level _C: its compiled extension lives in gsplat.cuda._backend.
    assert "from gsplat.cuda import _backend" in workflow
    assert "assert _backend._C is not None" in workflow


def test_all_three_scripts_share_one_copy_of_the_evidence_helpers() -> None:
    assert parity._sha256 is _evidence.sha256
    assert benchmark_metal_presets._sha256 is _evidence.sha256
    assert metal_release_gate._sha256 is _evidence.sha256
    assert parity._tree_sha256 is _evidence.tree_sha256
    assert benchmark_metal_presets._tree_sha256 is _evidence.tree_sha256
    assert parity._maximum_rss_bytes is _evidence.maximum_rss_bytes
    assert benchmark_metal_presets._maximum_rss_bytes is _evidence.maximum_rss_bytes


def test_shared_hashes_match_the_form_stored_in_committed_evidence(tmp_path: Path) -> None:
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "b").write_bytes(b"two" * 600_000)  # more than one read chunk
    (tmp_path / "a").write_bytes(b"one")
    expected = hashlib.sha256()
    for name in ("a", "sub/b"):
        expected.update(name.encode() + hashlib.sha256((tmp_path / name).read_bytes()).digest())

    assert _evidence.sha256(tmp_path / "a") == hashlib.sha256(b"one").hexdigest()
    assert _evidence.tree_sha256(tmp_path) == expected.hexdigest()


@pytest.mark.parametrize(("platform", "expected"), [("darwin", 7), ("linux", 7 * 1024)])
def test_maximum_rss_is_reported_in_bytes(monkeypatch, platform: str, expected: int) -> None:
    fake = SimpleNamespace(RUSAGE_SELF=0, getrusage=lambda who: SimpleNamespace(ru_maxrss=7))
    monkeypatch.setitem(sys.modules, "resource", fake)
    monkeypatch.setattr(_evidence.sys, "platform", platform)

    assert _evidence.maximum_rss_bytes() == expected


@pytest.mark.parametrize("script", SCRIPTS)
def test_script_imports_when_resource_is_unavailable(script: str) -> None:
    code = f"import sys; sys.modules['resource'] = None; import scripts.{script}"

    subprocess.run([sys.executable, "-c", code], cwd=ROOT, check=True)


@pytest.mark.parametrize("script", SCRIPTS)
def test_script_still_starts_when_run_by_path(script: str) -> None:
    command = [sys.executable, str(ROOT / "scripts" / f"{script}.py"), "--help"]

    subprocess.run(command, cwd=ROOT, check=True, capture_output=True)


def test_evaluator_renders_through_public_backend_names(monkeypatch, tmp_path: Path) -> None:
    from contextlib import nullcontext

    from backend.services import accelerator, colmap_io, ply_io
    from backend.services.splat_backends import cuda_gsplat

    class Tensor:
        def __init__(self, data):
            self.data = data

        def to(self, device):
            return self

        def float(self):
            return self

        def __truediv__(self, value):
            return self

        def permute(self, *axes):
            return {None: self}

        def cpu(self):
            return self

        def numpy(self):
            return self.data

    (tmp_path / "images").mkdir()
    Image.new("RGB", (8, 8)).save(tmp_path / "images" / "a.png")
    model = SimpleNamespace(
        images=[SimpleNamespace(name="a.png", camera_id=1)], cameras={1: object()}
    )
    torch = SimpleNamespace(no_grad=nullcontext, from_numpy=Tensor)
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setattr(accelerator, "device_str", lambda *args, **kwargs: "cuda")
    monkeypatch.setattr(ply_io, "read_3dgs_ply", lambda path: None)
    monkeypatch.setattr(colmap_io, "pick_best_submodel", lambda path: path)
    monkeypatch.setattr(colmap_io, "read_model", lambda path: model)
    monkeypatch.setattr(colmap_io, "world_to_cam_matrix", lambda image: np.eye(4))
    monkeypatch.setattr(cuda_gsplat, "import_training_deps", lambda: (torch, None))
    monkeypatch.setattr(cuda_gsplat, "camera_intrinsics", lambda *args: np.eye(3))
    monkeypatch.setattr(
        cuda_gsplat, "rasterize_cloud", lambda *args, **kwargs: Tensor(np.zeros((2, 2, 3)))
    )
    monkeypatch.setattr(cuda_gsplat, "psnr", lambda *args: 20.0)
    monkeypatch.setattr(cuda_gsplat, "ssim", lambda *args: SimpleNamespace(item=lambda: 0.5))

    [row] = parity._render_bundle("cuda", tmp_path / "x.ply", tmp_path, ["a.png"], None)

    assert (row["psnr"], row["ssim"]) == (20.0, 0.5)
