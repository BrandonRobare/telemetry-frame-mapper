from __future__ import annotations

import json
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy.exc import SQLAlchemyError

from backend.core.config import AppConfig
from backend.db.models import Image, Reconstruction, ReconstructionFrame, SessionLogEntry
from backend.db.models import Session as SessionModel
from backend.services.storage_lifecycle import (
    PolicyRule,
    _configured_roots,
    _disk_usage_pct,
    _is_relative_to_any,
    apply_policy,
)


class TestPolicyRule:
    def test_age_rule(self):
        r = PolicyRule(target="raw_frames", age_days=30)
        assert r.target == "raw_frames"
        assert r.age_days == 30
        assert r.disk_pct is None

    def test_disk_rule(self):
        r = PolicyRule(target="raw_frames", disk_pct=80.0)
        assert r.disk_pct == 80.0
        assert r.age_days is None

    def test_rejects_both(self):
        with pytest.raises(ValueError):
            PolicyRule(target="raw_frames", age_days=30, disk_pct=80.0)

    def test_rejects_neither(self):
        with pytest.raises(ValueError):
            PolicyRule(target="raw_frames")


class TestPathSafety:
    def test_is_relative_to_any(self, tmp_path):
        root = tmp_path / "safe"
        root.mkdir()
        child = root / "child"
        child.mkdir()
        outside = tmp_path / "outside"
        outside.mkdir()

        roots = (root,)
        assert _is_relative_to_any(child, roots) is True
        assert _is_relative_to_any(outside, roots) is False

    def test_configured_roots_are_absolute(self):
        cfg = AppConfig(
            imports_dir="./imports",
            processed_dir="./processed",
            exports_dir="./exports",
            data_dir="./data",
        )
        roots = _configured_roots(cfg)
        for r in roots:
            assert r.is_absolute()


class TestApplyPolicyDryRun:
    def test_dry_run_returns_candidates(self, tmp_path, db_session):
        """Dry run with a real temp dir should find candidates or return empty."""
        imports = tmp_path / "imports"
        imports.mkdir()
        session_dir = imports / "old_session"
        session_dir.mkdir()
        (session_dir / "frame.jpg").write_bytes(b"x" * 100)

        (tmp_path / "processed").mkdir()
        (tmp_path / "exports").mkdir()
        (tmp_path / "data").mkdir()

        cfg = AppConfig(
            imports_dir=str(imports),
            processed_dir=str(tmp_path / "processed"),
            exports_dir=str(tmp_path / "exports"),
            data_dir=str(tmp_path / "data"),
        )

        rules = [{"target": "raw_frames", "age_days": 0}]
        result = apply_policy(
            rules, execute=False, cfg=cfg, db=_old_session(db_session, session_dir)
        )
        assert result["mode"] == "dry-run"
        assert isinstance(result["candidates"], list)
        assert len(result["candidates"]) == 1
        assert result["candidates"][0]["action"] == "archive"
        assert isinstance(result["summary"], dict)

    def test_dry_run_rejects_unknown_target(self):
        result = apply_policy([{"target": "nonexistent", "age_days": 30}], execute=False)
        assert "error" in result

    def test_dry_run_rejects_invalid_rule(self):
        result = apply_policy(
            [{"target": "raw_frames", "age_days": 30, "disk_pct": 80}],
            execute=False,
        )
        assert "error" in result


class TestExecuteSafety:
    def test_execute_stays_inside_roots(self, tmp_path, db_session):
        imports = tmp_path / "imports"
        imports.mkdir()
        session_dir = imports / "test_session"
        session_dir.mkdir()
        (session_dir / "frame.jpg").write_bytes(b"x" * 100)

        (tmp_path / "processed").mkdir()
        (tmp_path / "exports").mkdir()
        (tmp_path / "data").mkdir()

        cfg = AppConfig(
            imports_dir=str(imports),
            processed_dir=str(tmp_path / "processed"),
            exports_dir=str(tmp_path / "exports"),
            data_dir=str(tmp_path / "data"),
        )

        rules = [{"target": "raw_frames", "age_days": 0}]
        result = apply_policy(
            rules, execute=False, cfg=cfg, db=_old_session(db_session, session_dir)
        )
        for c in result["candidates"]:
            assert any(Path(c["path"]).resolve().is_relative_to(r) for r in _configured_roots(cfg))

    def test_disk_usage_pct_returns_number(self):
        pct = _disk_usage_pct(".")
        assert isinstance(pct, float)
        assert 0.0 <= pct <= 100.0


class TestEndpoint:
    def test_apply_policy_endpoint_dry_run(self, client):
        rules = [{"target": "raw_frames", "age_days": 365 * 10}]
        resp = client.post(
            "/storage/apply-policy",
            json={"rules": rules, "execute": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["mode"] == "dry-run"
        assert "candidates" in data
        assert "summary" in data

    def test_apply_policy_invalid_target(self, client):
        resp = client.post(
            "/storage/apply-policy",
            json={
                "rules": [{"target": "nonexistent", "age_days": 30}],
                "execute": False,
            },
        )
        assert resp.status_code == 422


def _old_session(db_session, folder: Path, days: int = 1):
    """Record *folder* as a session imported *days* ago and return the database."""
    db_session.add(
        SessionModel(
            name="old",
            folder_path=str(folder.resolve()),
            imported_at=datetime.now(UTC) - timedelta(days=days),
        )
    )
    db_session.commit()
    return db_session


def test_execute_archives_age_based_raw_frames(tmp_path, db_session):
    imports = tmp_path / "imports"
    imports.mkdir()
    session_dir = imports / "old_session"
    session_dir.mkdir()
    (session_dir / "frame.jpg").write_bytes(b"x" * 100)

    (tmp_path / "processed").mkdir()
    exports = tmp_path / "exports"
    exports.mkdir()
    (tmp_path / "data").mkdir()

    cfg = AppConfig(
        imports_dir=str(imports),
        processed_dir=str(tmp_path / "processed"),
        exports_dir=str(exports),
        data_dir=str(tmp_path / "data"),
    )

    result = apply_policy(
        [{"target": "raw_frames", "age_days": 0}],
        execute=True,
        cfg=cfg,
        db=_old_session(db_session, session_dir),
    )

    assert result["summary"]["archived_items"] == 1
    assert result["summary"].get("removed_items", 0) == 0
    archived = Path(result["executed"]["archived"][0]["archive_path"])
    assert archived.exists()
    assert archived.is_dir()
    assert not session_dir.exists()
    assert archived.is_relative_to((exports / "storage_archive").resolve())


def test_execute_does_not_expose_storage_exception(tmp_path, db_session, monkeypatch):
    imports = tmp_path / "imports"
    imports.mkdir()
    session_dir = imports / "old_session"
    session_dir.mkdir()
    (session_dir / "frame.jpg").write_bytes(b"x")
    exports = tmp_path / "exports"
    exports.mkdir()
    (tmp_path / "processed").mkdir()
    (tmp_path / "data").mkdir()
    cfg = AppConfig(
        imports_dir=str(imports),
        processed_dir=str(tmp_path / "processed"),
        exports_dir=str(exports),
        data_dir=str(tmp_path / "data"),
    )
    def fail_move(*_):
        raise OSError(r"C:\internal\secret")

    monkeypatch.setattr("backend.services.storage_lifecycle.shutil.move", fail_move)

    result = apply_policy(
        [{"target": "raw_frames", "age_days": 0}],
        execute=True, cfg=cfg, db=_old_session(db_session, session_dir),
    )

    assert result["executed"]["failed"] == [
        {"path": str(session_dir.resolve()), "reason": "operation failed"}
    ]


def test_apply_policy_without_db_dry_run_returns_empty_candidates(tmp_path):
    cfg = AppConfig(
        imports_dir=str(tmp_path / "imports"),
        processed_dir=str(tmp_path / "processed"),
        exports_dir=str(tmp_path / "exports"),
        data_dir=str(tmp_path / "data"),
    )
    result = apply_policy([{"target": "raw_frames", "age_days": 0}], execute=False, cfg=cfg)
    assert result["mode"] == "dry-run"
    assert result["candidates"] == []


def test_apply_policy_uses_session_import_date_for_dry_run(tmp_path, db_session):
    imports = tmp_path / "imports"
    imports.mkdir()
    session_dir = imports / "old_session"
    session_dir.mkdir()
    (session_dir / "frame.jpg").write_bytes(b"x" * 100)
    (tmp_path / "processed").mkdir()
    (tmp_path / "exports").mkdir()
    (tmp_path / "data").mkdir()
    cfg = AppConfig(
        imports_dir=str(imports),
        processed_dir=str(tmp_path / "processed"),
        exports_dir=str(tmp_path / "exports"),
        data_dir=str(tmp_path / "data"),
    )

    result = apply_policy(
        [{"target": "raw_frames", "age_days": 5}],
        execute=False, cfg=cfg, db=_old_session(db_session, session_dir, 10),
    )

    assert len(result["candidates"]) == 1
    assert "Age 10d" in result["candidates"][0]["reason"]


class TestSessionMatchingIsExact:
    """Regression tests for #643: folder_path lookup must be an exact path
    match, not an unescaped LIKE substring, and must never fall back to an
    arbitrary row when the match is ambiguous or absent (this decides
    whether we delete a user's data).
    """

    @staticmethod
    def _cfg(tmp_path: Path, imports: Path) -> AppConfig:
        (tmp_path / "processed").mkdir(exist_ok=True)
        (tmp_path / "exports").mkdir(exist_ok=True)
        (tmp_path / "data").mkdir(exist_ok=True)
        return AppConfig(
            imports_dir=str(imports),
            processed_dir=str(tmp_path / "processed"),
            exports_dir=str(tmp_path / "exports"),
            data_dir=str(tmp_path / "data"),
        )

    def test_short_name_is_not_matched_by_substring_of_older_session(
        self, tmp_path, db_session
    ):
        """Exact scenario from #643: imports/10 (imported today) sits next to
        imports/2026-01-10 (imported 200 days ago). A substring LIKE match on
        "10" hits both rows; picking .first() can return the 200-day-old row
        for the *fresh* "10" directory and archive today's data.
        """
        imports = tmp_path / "imports"
        imports.mkdir()

        old_dir = imports / "2026-01-10"
        old_dir.mkdir()
        (old_dir / "frame.jpg").write_bytes(b"x" * 100)

        fresh_dir = imports / "10"
        fresh_dir.mkdir()
        (fresh_dir / "frame.jpg").write_bytes(b"x" * 100)

        # Insert the old session first so an order-dependent `.first()` over
        # a substring match is the row most likely returned for both dirs.
        db_session.add(
            SessionModel(
                name="old",
                folder_path=str(old_dir.resolve()),
                imported_at=datetime.now(UTC) - timedelta(days=200),
            )
        )
        db_session.add(
            SessionModel(
                name="fresh",
                folder_path=str(fresh_dir.resolve()),
                imported_at=datetime.now(UTC),
            )
        )
        db_session.commit()

        cfg = self._cfg(tmp_path, imports)
        result = apply_policy(
            [{"target": "raw_frames", "age_days": 90}],
            execute=False,
            cfg=cfg,
            db=db_session,
        )

        candidate_paths = {c["path"] for c in result["candidates"]}
        assert str(old_dir.resolve()) in candidate_paths
        assert str(fresh_dir.resolve()) not in candidate_paths

    def test_wildcard_named_directory_matches_nothing(self, tmp_path, db_session):
        """A directory literally named "%" must not match every row via an
        unescaped LIKE pattern."""
        imports = tmp_path / "imports"
        imports.mkdir()

        wild_dir = imports / "%"
        wild_dir.mkdir()
        (wild_dir / "frame.jpg").write_bytes(b"x" * 100)

        db_session.add(
            SessionModel(
                name="unrelated-old",
                folder_path=str(tmp_path / "somewhere-else"),
                imported_at=datetime.now(UTC) - timedelta(days=200),
            )
        )
        db_session.commit()

        cfg = self._cfg(tmp_path, imports)
        result = apply_policy(
            [{"target": "raw_frames", "age_days": 90}],
            execute=False,
            cfg=cfg,
            db=db_session,
        )

        candidate_paths = {c["path"] for c in result["candidates"]}
        assert str(wild_dir.resolve()) not in candidate_paths

    def test_ambiguous_duplicate_rows_are_skipped_not_first(self, tmp_path, db_session):
        """Two rows sharing the same folder_path is ambiguous; an arbitrary
        `.first()` pick is not safe on a delete path."""
        imports = tmp_path / "imports"
        imports.mkdir()

        session_dir = imports / "dup_session"
        session_dir.mkdir()
        (session_dir / "frame.jpg").write_bytes(b"x" * 100)

        db_session.add(
            SessionModel(
                name="dup-old",
                folder_path=str(session_dir.resolve()),
                imported_at=datetime.now(UTC) - timedelta(days=200),
            )
        )
        db_session.add(
            SessionModel(
                name="dup-fresh",
                folder_path=str(session_dir.resolve()),
                imported_at=datetime.now(UTC),
            )
        )
        db_session.commit()

        cfg = self._cfg(tmp_path, imports)
        result = apply_policy(
            [{"target": "raw_frames", "age_days": 90}],
            execute=False,
            cfg=cfg,
            db=db_session,
        )

        candidate_paths = {c["path"] for c in result["candidates"]}
        assert str(session_dir.resolve()) not in candidate_paths

    def test_unmatched_directory_is_skipped_not_aged_by_mtime(self, tmp_path, db_session):
        """No DB row at all for this directory: must be skipped outright, not
        aged from filesystem mtime as a fallback."""
        imports = tmp_path / "imports"
        imports.mkdir()

        orphan_dir = imports / "orphan_session"
        orphan_dir.mkdir()
        (orphan_dir / "frame.jpg").write_bytes(b"x" * 100)

        old_time = (datetime.now(UTC) - timedelta(days=200)).timestamp()
        os.utime(orphan_dir, (old_time, old_time))

        cfg = self._cfg(tmp_path, imports)
        result = apply_policy(
            [{"target": "raw_frames", "age_days": 90}],
            execute=False,
            cfg=cfg,
            db=db_session,
        )

        candidate_paths = {c["path"] for c in result["candidates"]}
        assert str(orphan_dir.resolve()) not in candidate_paths


class TestReconstructionArtifactsClearDbPaths:
    """Regression tests for #644: sweeping a reconstruction's artifacts off disk
    must clear the columns that pointed at them, so the API never advertises a
    path that no longer exists, and the archive destination stays recoverable.
    """

    @staticmethod
    def _cfg(tmp_path: Path) -> AppConfig:
        for name in ("imports", "processed", "exports", "data"):
            (tmp_path / name).mkdir(exist_ok=True)
        return AppConfig(
            imports_dir=str(tmp_path / "imports"),
            processed_dir=str(tmp_path / "processed"),
            exports_dir=str(tmp_path / "exports"),
            data_dir=str(tmp_path / "data"),
        )

    @staticmethod
    def _rec(tmp_path: Path, db_session, *, age_days: int) -> Reconstruction:
        session = SessionModel(
            name="old",
            folder_path=str(tmp_path / "imports" / "old_session"),
            imported_at=datetime.now(UTC) - timedelta(days=age_days),
        )
        db_session.add(session)
        db_session.commit()

        rec_dir = tmp_path / "exports" / "5"
        rec_dir.mkdir(parents=True, exist_ok=True)
        splat = rec_dir / "splat.ply"
        splat.write_bytes(b"x" * 100)
        pointcloud = rec_dir / "points.ply"
        pointcloud.write_bytes(b"x" * 100)

        rec = Reconstruction(
            session_id=session.id,
            status="complete",
            splat_path=str(splat),
            pointcloud_path=str(pointcloud),
            completed_at=datetime.now(UTC) - timedelta(days=age_days),
        )
        db_session.add(rec)
        db_session.commit()
        return rec

    def test_archive_nulls_paths_and_marks_reconstruction_archived(self, tmp_path, db_session):
        cfg = self._cfg(tmp_path)
        rec_id = self._rec(tmp_path, db_session, age_days=60).id

        result = apply_policy(
            [{"target": "reconstruction_artifacts", "age_days": 30}],
            execute=True,
            cfg=cfg,
            db=db_session,
        )

        assert result["summary"]["archived_items"] == 2
        db_session.expire_all()
        rec = db_session.query(Reconstruction).filter(Reconstruction.id == rec_id).one()
        assert rec.splat_path is None
        assert rec.pointcloud_path is None
        assert rec.status == "archived"

    def test_delete_nulls_paths(self, tmp_path, db_session):
        cfg = self._cfg(tmp_path)
        rec_id = self._rec(tmp_path, db_session, age_days=10).id

        # Disk pressure is what deletes now; `age_days: 0` is an age rule and
        # archives like any other age rule (#642).
        result = apply_policy(
            [{"target": "reconstruction_artifacts", "disk_pct": 0}],
            execute=True,
            cfg=cfg,
            db=db_session,
        )

        assert result["summary"]["removed_items"] == 2
        db_session.expire_all()
        rec = db_session.query(Reconstruction).filter(Reconstruction.id == rec_id).one()
        assert rec.splat_path is None
        assert rec.pointcloud_path is None
        assert rec.status == "archived"

    def test_no_row_references_a_path_that_no_longer_exists(self, tmp_path, db_session):
        cfg = self._cfg(tmp_path)
        self._rec(tmp_path, db_session, age_days=60)

        apply_policy(
            [{"target": "reconstruction_artifacts", "age_days": 30}],
            execute=True,
            cfg=cfg,
            db=db_session,
        )

        db_session.expire_all()
        for row in db_session.query(Reconstruction).all():
            for value in (row.splat_path, row.pointcloud_path):
                assert value is None or Path(value).exists()

    def test_archive_destination_is_recorded_in_a_manifest(self, tmp_path, db_session):
        cfg = self._cfg(tmp_path)
        self._rec(tmp_path, db_session, age_days=60)

        result = apply_policy(
            [{"target": "reconstruction_artifacts", "age_days": 30}],
            execute=True,
            cfg=cfg,
            db=db_session,
        )

        manifest = tmp_path / "exports" / "storage_archive" / "manifest.jsonl"
        assert manifest.exists()
        recorded = [json.loads(line) for line in manifest.read_text().splitlines()]
        assert {e["archive_path"] for e in recorded} == {
            e["archive_path"] for e in result["executed"]["archived"]
        }
        for entry in recorded:
            assert Path(entry["archive_path"]).exists()


class TestDiskPressureDeletes:
    """Regression tests for #642: a disk_pct rule must free real bytes. The
    archive root lives on the same volume in the default layout, so archiving
    under disk pressure frees nothing - every target has to delete, and all
    targets have to agree under one rule.
    """

    @staticmethod
    def _cfg(tmp_path: Path) -> AppConfig:
        for name in ("imports", "processed", "exports", "data"):
            (tmp_path / name).mkdir(exist_ok=True)
        return AppConfig(
            imports_dir=str(tmp_path / "imports"),
            processed_dir=str(tmp_path / "processed"),
            exports_dir=str(tmp_path / "exports"),
            data_dir=str(tmp_path / "data"),
        )

    @staticmethod
    def _session_dir(tmp_path: Path, db_session) -> Path:
        session_dir = (tmp_path / "imports" / "frames_session").resolve()
        session_dir.mkdir(parents=True, exist_ok=True)
        (session_dir / "frame.jpg").write_bytes(b"x" * 100)
        db_session.add(
            SessionModel(
                name="frames",
                folder_path=str(session_dir),
                imported_at=datetime.now(UTC) - timedelta(days=10),
            )
        )
        db_session.commit()
        return session_dir

    def test_disk_rule_deletes_raw_frames(self, tmp_path, db_session):
        cfg = self._cfg(tmp_path)
        session_dir = self._session_dir(tmp_path, db_session)

        # disk_pct=0 always trips: usage is never below 0%.
        result = apply_policy(
            [{"target": "raw_frames", "disk_pct": 0}],
            execute=True,
            cfg=cfg,
            db=db_session,
        )

        assert result["summary"]["removed_items"] == 1
        assert result["summary"]["archived_items"] == 0
        assert not session_dir.exists()
        # Nothing was merely moved onto the same volume.
        assert not (tmp_path / "exports" / "storage_archive").exists()

    def test_disk_rule_deletes_reconstruction_artifacts(self, tmp_path, db_session):
        cfg = self._cfg(tmp_path)
        rec_id = TestReconstructionArtifactsClearDbPaths._rec(
            tmp_path, db_session, age_days=10
        ).id

        result = apply_policy(
            [{"target": "reconstruction_artifacts", "disk_pct": 0}],
            execute=True,
            cfg=cfg,
            db=db_session,
        )

        assert result["summary"]["removed_items"] == 2
        assert result["summary"]["archived_items"] == 0
        assert not (tmp_path / "exports" / "storage_archive").exists()
        db_session.expire_all()
        rec = db_session.query(Reconstruction).filter(Reconstruction.id == rec_id).one()
        assert rec.splat_path is None
        assert rec.pointcloud_path is None

    def test_both_targets_take_the_same_action_under_one_rule(self, tmp_path, db_session):
        cfg = self._cfg(tmp_path)
        self._session_dir(tmp_path, db_session)
        TestReconstructionArtifactsClearDbPaths._rec(tmp_path, db_session, age_days=10)

        result = apply_policy(
            [
                {"target": "raw_frames", "disk_pct": 0},
                {"target": "reconstruction_artifacts", "disk_pct": 0},
            ],
            execute=False,
            cfg=cfg,
            db=db_session,
        )

        assert len(result["candidates"]) == 3
        assert {c["action"] for c in result["candidates"]} == {"delete"}

    def test_age_rule_still_archives(self, tmp_path, db_session):
        """Age-based rules keep archiving - including `age_days: 0`, which the
        old truthiness check read as delete."""
        cfg = self._cfg(tmp_path)
        self._session_dir(tmp_path, db_session)
        TestReconstructionArtifactsClearDbPaths._rec(tmp_path, db_session, age_days=10)

        result = apply_policy(
            [
                {"target": "raw_frames", "age_days": 0},
                {"target": "reconstruction_artifacts", "age_days": 0},
            ],
            execute=True,
            cfg=cfg,
            db=db_session,
        )

        assert result["summary"]["archived_items"] == 3
        assert result["summary"]["removed_items"] == 0
        for entry in result["executed"]["archived"]:
            assert Path(entry["archive_path"]).exists()


class TestRawFramesKeepSessionsUsable:
    """#969: moving a session's photos must not leave its rows pointing at the old place."""

    @staticmethod
    def _setup(tmp_path, db_session):
        cfg = TestDiskPressureDeletes._cfg(tmp_path)
        folder = TestDiskPressureDeletes._session_dir(tmp_path, db_session)
        (folder / "sub").mkdir()
        (folder / "sub" / "b.jpg").write_bytes(b"b")
        lookalike = folder.parent / "frames_session_2" / "c.jpg"
        session = db_session.query(SessionModel).filter_by(folder_path=str(folder)).one()
        images = [
            Image(session_id=session.id, filename=p.name, filepath=str(p))
            for p in (folder / "frame.jpg", folder / "sub" / "b.jpg", lookalike)
        ]
        db_session.add_all(images)
        db_session.commit()
        return cfg, folder, session, images

    @staticmethod
    def _apply(cfg, db_session, **rule):
        rule = rule or {"age_days": 1}
        return apply_policy(
            [{"target": "raw_frames", **rule}], execute=True, cfg=cfg, db=db_session
        )

    def test_archiving_updates_every_path_into_the_folder(self, tmp_path, db_session):
        cfg, folder, session, images = self._setup(tmp_path, db_session)
        subfolder = SessionModel(name="sub", folder_path=str(folder / "sub"))
        db_session.add(subfolder)
        db_session.flush()
        rec = Reconstruction(session_id=session.id, status="complete")
        db_session.add(rec)
        db_session.commit()
        link = tmp_path / "data" / "colmap" / str(rec.id) / "images" / "s1_frame.jpg"
        link.parent.mkdir(parents=True)
        link.symlink_to(folder / "frame.jpg")
        untouched = images[2].filepath

        result = self._apply(cfg, db_session)

        archive = Path(result["executed"]["archived"][0]["archive_path"])
        db_session.expire_all()
        assert session.folder_path == str(archive)
        assert subfolder.folder_path == str(archive / "sub")
        assert [i.filepath for i in images] == [
            str(archive / "frame.jpg"), str(archive / "sub" / "b.jpg"), untouched,
        ]
        assert Path(images[0].filepath).is_file() and Path(images[1].filepath).is_file()
        assert link.is_symlink() and link.read_bytes() == b"x" * 100
        [entry] = db_session.query(SessionLogEntry).filter_by(session_id=session.id).all()
        assert entry.event_type == "raw_frames_archived"

    def test_a_failed_save_moves_the_folder_back(self, tmp_path, db_session, monkeypatch):
        cfg, folder, session, images = self._setup(tmp_path, db_session)

        def fail():
            raise SQLAlchemyError("database is locked")

        monkeypatch.setattr(db_session, "commit", fail)
        result = self._apply(cfg, db_session)

        assert result["executed"]["failed"] == [
            {"path": str(folder), "reason": "operation failed"}
        ]
        assert (folder / "frame.jpg").is_file()
        db_session.expire_all()
        assert session.folder_path == str(folder)
        assert images[0].filepath == str(folder / "frame.jpg")

    def test_disk_pressure_delete_is_recorded_on_the_session(self, tmp_path, db_session):
        cfg, folder, session, _ = self._setup(tmp_path, db_session)

        self._apply(cfg, db_session, disk_pct=0)

        assert not folder.exists()
        [entry] = db_session.query(SessionLogEntry).filter_by(session_id=session.id).all()
        assert entry.event_type == "raw_frames_deleted"

    def test_photos_in_use_by_a_running_reconstruction_are_left_alone(self, tmp_path, db_session):
        cfg, folder, _, images = self._setup(tmp_path, db_session)
        merged = SessionModel(name="merged into", folder_path=str(tmp_path / "elsewhere"))
        db_session.add(merged)
        db_session.flush()
        rec = Reconstruction(session_id=merged.id, status="running_colmap")
        db_session.add(rec)
        db_session.flush()
        db_session.add(ReconstructionFrame(reconstruction_id=rec.id, image_id=images[0].id))
        db_session.commit()

        assert self._apply(cfg, db_session)["candidates"] == []
        assert folder.is_dir()


@pytest.mark.parametrize("status", ["complete", "failed", "running_colmap"])
def test_colmap_rule_removes_only_the_feature_database_of_finished_runs(
    tmp_path, db_session, status
):
    cfg = TestDiskPressureDeletes._cfg(tmp_path)
    workspace = tmp_path / "data" / "colmap" / "7"
    (workspace / "sparse" / "0").mkdir(parents=True)
    (workspace / "database.db").write_bytes(b"x" * 100)
    # Mesh and orthomosaic exports still read these after the run.
    keep = [workspace / "sparse" / "0" / "points3D.txt", workspace / "geo_transform.json"]
    for path in keep:
        path.write_text("needed")
    session = SessionModel(name="s", folder_path=str(tmp_path / "s"))
    db_session.add(session)
    db_session.flush()
    db_session.add(
        Reconstruction(session_id=session.id, status=status, colmap_dir=str(workspace))
    )
    db_session.commit()

    result = apply_policy(
        [{"target": "colmap_intermediates", "disk_pct": 0}], execute=True, cfg=cfg, db=db_session
    )

    finished = status != "running_colmap"
    assert [c["bytes"] for c in result["candidates"]] == ([100] if finished else [])
    assert (workspace / "database.db").exists() is not finished
    assert all(path.is_file() for path in keep)


def _root_cfg(tmp_path) -> AppConfig:
    names = ("imports", "processed", "exports", "data")
    for name in names:
        (tmp_path / name).mkdir()
    return AppConfig(**{f"{name}_dir": str(tmp_path / name) for name in names})


def _finished_rec(db, **columns) -> Reconstruction:
    session = SessionModel(name="S", folder_path="/nowhere")
    db.add(session)
    db.commit()
    columns.setdefault("completed_at", datetime.now(UTC) - timedelta(days=10))
    rec = Reconstruction(session_id=session.id, status="complete", **columns)
    db.add(rec)
    db.commit()
    return rec


def test_rule_values_that_do_not_convert_are_rejected():
    result = apply_policy([{"target": "raw_frames", "age_days": "soon"}], execute=False)
    assert result == {"error": "Invalid storage-policy rule"}


def test_execute_without_db_is_refused(tmp_path):
    result = apply_policy(
        [{"target": "raw_frames", "age_days": 1}], execute=True, cfg=_root_cfg(tmp_path)
    )
    assert result == {"error": "db session required for execute mode"}


@pytest.mark.parametrize(
    "target", ["raw_frames", "colmap_intermediates", "reconstruction_artifacts"]
)
def test_young_empty_and_untouchable_items_are_not_candidates(tmp_path, db_session, target):
    cfg = _root_cfg(tmp_path)
    imports = tmp_path / "imports"
    (imports / "loose.txt").write_text("x")
    (imports / "young").mkdir()
    (imports / "young" / "a.jpg").write_bytes(b"x")
    _old_session(db_session, imports / "young", days=1)
    (imports / "empty").mkdir()
    _old_session(db_session, imports / "empty", days=100)
    colmap = tmp_path / "data" / "colmap" / "1"
    colmap.mkdir(parents=True)
    (colmap / "database.db").write_bytes(b"x")
    outside = tmp_path / "outside.ply"
    outside.write_bytes(b"x")
    (tmp_path / "exports" / "young.ply").write_bytes(b"x")
    _finished_rec(db_session, colmap_dir=str(colmap))
    _finished_rec(db_session, splat_path=str(outside), mesh_glb_path=str(tmp_path / "gone.glb"))
    _finished_rec(
        db_session,
        splat_path=str(tmp_path / "exports" / "young.ply"),
        completed_at=datetime.now(UTC),
    )
    _finished_rec(db_session, splat_path=str(outside), completed_at=None)

    result = apply_policy([{"target": target, "age_days": 5}], cfg=cfg, db=db_session)

    assert result["candidates"] == []


def test_raw_frames_without_an_import_date_age_by_folder_and_a_missing_root_is_empty(
    tmp_path, db_session
):
    cfg = _root_cfg(tmp_path)
    folder = tmp_path / "imports" / "s"
    folder.mkdir()
    (folder / "a.jpg").write_bytes(b"xy")
    db_session.add(SessionModel(name="s", folder_path=str(folder.resolve())))
    db_session.commit()
    db_session.query(SessionModel).update({"imported_at": None})
    db_session.commit()
    os.utime(folder, (0, 0))
    rules = [{"target": "raw_frames", "age_days": 5}]

    [candidate] = apply_policy(rules, cfg=cfg, db=db_session)["candidates"]

    assert candidate["bytes"] == 2 and candidate["reason"].endswith("d > 5d threshold")
    missing = AppConfig(imports_dir=str(tmp_path / "no-such"))
    assert apply_policy(rules, cfg=missing, db=db_session)["candidates"] == []


def test_disk_rule_below_the_threshold_finds_nothing(tmp_path, db_session, monkeypatch):
    cfg = _root_cfg(tmp_path)
    splat = tmp_path / "exports" / "a.ply"
    splat.write_bytes(b"x")
    _finished_rec(db_session, splat_path=str(splat))
    monkeypatch.setattr("backend.services.storage_lifecycle._disk_usage_pct", lambda _p: 10.0)
    rules = [{"target": "reconstruction_artifacts", "disk_pct": 90}]

    result = apply_policy(rules, execute=True, cfg=cfg, db=db_session)

    assert result["candidates"] == [] and splat.exists()


def test_dry_run_touches_neither_files_nor_rows(tmp_path, db_session):
    cfg = _root_cfg(tmp_path)
    splat = tmp_path / "exports" / "a.ply"
    splat.write_bytes(b"x")
    rec = _finished_rec(db_session, splat_path=str(splat))

    result = apply_policy(
        [{"target": "reconstruction_artifacts", "age_days": 1}], cfg=cfg, db=db_session
    )

    assert result["mode"] == "dry-run" and "executed" not in result
    assert result["summary"] == {"total_items": 1, "total_bytes": 1, "actions": {"archive": 1}}
    db_session.refresh(rec)
    assert splat.exists() and (rec.splat_path, rec.status) == (str(splat), "complete")


def test_execute_handles_vanished_outside_and_unresolvable_candidates(
    tmp_path, db_session, monkeypatch
):
    cfg = _root_cfg(tmp_path)
    rec = _finished_rec(db_session, splat_path=str(tmp_path / "exports" / "gone.ply"))
    outside = tmp_path / "outside.ply"
    outside.write_bytes(b"x")
    broken = tmp_path / "exports" / "broken.ply"
    broken.write_bytes(b"x")
    gone = rec.splat_path
    candidates = [
        {"path": gone, "bytes": 0, "action": "delete", "rec_id": rec.id, "field": "splat_path"},
        {"path": str(broken), "bytes": 1, "action": "delete"},
        {"path": str(outside), "bytes": 1, "action": "delete"},
    ]
    monkeypatch.setattr(
        "backend.services.storage_lifecycle._discover_candidates", lambda *_: candidates
    )
    real_resolve = Path.resolve

    def resolve(self, *args, **kwargs):
        if self.name == "broken.ply":
            raise OSError("loop")
        return real_resolve(self, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", resolve)

    result = apply_policy(
        [{"target": "reconstruction_artifacts", "age_days": 1}],
        execute=True, cfg=cfg, db=db_session,
    )

    assert result["executed"] == {
        "removed": [gone],
        "unrecorded": [],
        "archived": [],
        "failed": [
            {"path": str(broken), "reason": "resolve error"},
            {"path": str(outside.resolve()), "reason": "outside storage roots"},
        ],
        "manifest": None,
    }
    assert outside.exists() and broken.exists()
    db_session.refresh(rec)
    assert (rec.splat_path, rec.status) == (None, "archived")


@pytest.mark.parametrize(("rule", "call"), [("disk_pct", "unlink"), ("age_days", "move")])
def test_a_failed_delete_or_move_keeps_the_row_and_the_rest_proceed(
    tmp_path, db_session, monkeypatch, rule, call
):
    cfg = _root_cfg(tmp_path)
    stuck = tmp_path / "exports" / "stuck.ply"
    stuck.write_bytes(b"x")
    mesh = tmp_path / "exports" / "mesh.glb"
    mesh.write_bytes(b"x")
    rec = _finished_rec(db_session, splat_path=str(stuck), mesh_glb_path=str(mesh))
    owner = Path if call == "unlink" else __import__("shutil")
    real = getattr(owner, call)

    def fail_for_stuck(source, *args, **kwargs):
        if Path(source).name == "stuck.ply":
            raise OSError("busy")
        return real(source, *args, **kwargs)

    monkeypatch.setattr(owner, call, fail_for_stuck)

    result = apply_policy(
        [{"target": "reconstruction_artifacts", rule: 1 if rule == "age_days" else 0}],
        execute=True, cfg=cfg, db=db_session,
    )

    assert result["executed"]["failed"] == [
        {"path": str(stuck.resolve()), "reason": "operation failed"}
    ]
    assert result["summary"]["failed_items"] == 1
    db_session.refresh(rec)
    assert stuck.exists() and not mesh.exists()
    assert (rec.splat_path, rec.mesh_glb_path, rec.status) == (str(stuck), None, "complete")


def _archive_items(tmp_path, db_session):
    """One old session folder and one old splat, with the rules that archive both."""
    cfg = _root_cfg(tmp_path)
    folder = tmp_path / "imports" / "flight"
    folder.mkdir()
    (folder / "frame.jpg").write_bytes(b"x")
    _old_session(db_session, folder, days=10)
    splat = tmp_path / "exports" / "splat.ply"
    splat.write_bytes(b"x")
    rec = _finished_rec(db_session, splat_path=str(splat))
    session = db_session.query(SessionModel).filter_by(folder_path=str(folder)).one()
    rules = [
        {"target": "raw_frames", "age_days": 1},
        {"target": "reconstruction_artifacts", "age_days": 1},
    ]
    return cfg, folder, session, splat, rec, rules


def _manifest_paths(cfg) -> list[str]:
    manifest = Path(cfg.exports_dir) / "storage_archive" / "manifest.jsonl"
    lines = manifest.read_text(encoding="utf-8").splitlines()
    return [json.loads(line)["archive_path"] for line in lines]


@pytest.mark.parametrize("failing_commit", [1, 2, 3])
def test_a_failed_database_write_never_hides_archived_files(
    tmp_path, db_session, monkeypatch, failing_commit
):
    """Each item is either archived, listed and recorded, or still where it was."""
    cfg, folder, session, splat, rec, rules = _archive_items(tmp_path, db_session)
    real_commit = db_session.commit
    commits = []

    def commit():
        commits.append(1)
        if len(commits) == failing_commit:
            raise SQLAlchemyError("database is locked")
        real_commit()

    monkeypatch.setattr(db_session, "commit", commit)
    result = apply_policy(rules, execute=True, cfg=cfg, db=db_session)

    executed = result["executed"]
    archived = {e["path"]: e["archive_path"] for e in executed["archived"]}
    failed = {e["path"] for e in executed["failed"]}
    db_session.expire_all()
    stored = {folder: session.folder_path, splat: rec.splat_path}
    for original, reference in stored.items():
        path = str(original.resolve())
        assert (path in archived) != (path in failed)
        assert original.exists() == (path in failed)
        if path in archived:
            assert Path(archived[path]).exists()
            assert archived[path] in _manifest_paths(cfg)
            assert reference in (None, archived[path])
        else:
            assert reference == str(original)


def test_an_unwritable_manifest_leaves_everything_in_place(tmp_path, db_session, monkeypatch):
    cfg, folder, session, splat, rec, rules = _archive_items(tmp_path, db_session)

    def fail(*_):
        raise OSError("disk full")

    monkeypatch.setattr("backend.services.storage_lifecycle._write_archive_manifest", fail)
    result = apply_policy(rules, execute=True, cfg=cfg, db=db_session)

    assert result["summary"]["archived_items"] == 0
    assert result["summary"]["failed_items"] == 2
    assert result["executed"]["manifest"] is None
    db_session.expire_all()
    assert (folder / "frame.jpg").exists() and splat.exists()
    assert (session.folder_path, rec.splat_path) == (str(folder), str(splat))


def _fail_commits(monkeypatch, db_session, *numbers):
    """Make the numbered commits of *db_session* fail, counting from 1."""
    real_commit = db_session.commit
    commits = []

    def commit():
        commits.append(1)
        if len(commits) in numbers:
            raise SQLAlchemyError("database is locked")
        real_commit()

    monkeypatch.setattr(db_session, "commit", commit)


_DISK_RULE = [{"target": "reconstruction_artifacts", "disk_pct": 0}]


def _two_artifacts(tmp_path, db_session):
    cfg = _root_cfg(tmp_path)
    splat = tmp_path / "exports" / "splat.ply"
    splat.write_bytes(b"x")
    mesh = tmp_path / "exports" / "mesh.glb"
    mesh.write_bytes(b"x")
    rec = _finished_rec(db_session, splat_path=str(splat), mesh_glb_path=str(mesh))
    return cfg, rec, splat, mesh


@pytest.mark.parametrize("vanished", [False, True], ids=["deleted", "already-gone"])
def test_an_unrecorded_delete_is_reported_once_and_repaired_by_the_next_run(
    tmp_path, db_session, monkeypatch, vanished
):
    cfg, rec, splat, mesh = _two_artifacts(tmp_path, db_session)
    if vanished:
        # Gone between discovery and the sweep.
        real_exists = Path.exists
        seen = []

        def exists(path):
            if path.name == "splat.ply":
                seen.append(1)
                if len(seen) > 1:
                    path.unlink(missing_ok=True)
            return real_exists(path)

        monkeypatch.setattr(Path, "exists", exists)
    _fail_commits(monkeypatch, db_session, 1)

    executed = apply_policy(_DISK_RULE, execute=True, cfg=cfg, db=db_session)["executed"]
    monkeypatch.undo()

    assert executed["removed"] == [str(splat.resolve()), str(mesh.resolve())]
    assert executed["unrecorded"] == [str(splat.resolve())]
    assert executed["failed"] == []
    db_session.refresh(rec)
    assert (rec.splat_path, rec.mesh_glb_path) == (str(splat), None)

    apply_policy(_DISK_RULE, execute=True, cfg=cfg, db=db_session)

    db_session.refresh(rec)
    assert (rec.splat_path, rec.status) == (None, "archived")


def test_the_repair_leaves_a_file_that_is_back(tmp_path, db_session, monkeypatch):
    cfg, rec, splat, _ = _two_artifacts(tmp_path, db_session)
    _fail_commits(monkeypatch, db_session, 1)
    apply_policy(_DISK_RULE, execute=True, cfg=cfg, db=db_session)
    monkeypatch.undo()
    splat.write_bytes(b"made again")

    # An age rule that matches nothing: only the repair runs.
    apply_policy(
        [{"target": "reconstruction_artifacts", "age_days": 9999}],
        execute=True, cfg=cfg, db=db_session,
    )

    db_session.refresh(rec)
    assert (rec.splat_path, rec.status) == (str(splat), "complete")


def test_an_unrecorded_photo_delete_reaches_the_session_log_on_the_next_run(
    tmp_path, db_session, monkeypatch
):
    cfg = _root_cfg(tmp_path)
    folder = tmp_path / "imports" / "flight"
    folder.mkdir()
    (folder / "frame.jpg").write_bytes(b"x")
    _old_session(db_session, folder)
    rules = [{"target": "raw_frames", "disk_pct": 0}]
    # The next run's repair fails too, and is kept for the one after.
    _fail_commits(monkeypatch, db_session, 1, 2)

    first = apply_policy(rules, execute=True, cfg=cfg, db=db_session)["executed"]
    apply_policy(rules, execute=True, cfg=cfg, db=db_session)
    apply_policy(rules, execute=True, cfg=cfg, db=db_session)

    assert not folder.exists()
    assert first["removed"] == first["unrecorded"] == [str(folder.resolve())]
    assert first["failed"] == []
    [entry] = db_session.query(SessionLogEntry).all()
    assert entry.event_type == "raw_frames_deleted"


def test_policy_skips_session_containing_live_database(tmp_path, db_session, monkeypatch):
    cfg = _root_cfg(tmp_path)
    folder = tmp_path / "imports" / "old"
    folder.mkdir()
    database = folder / "custom.sqlite"
    database.write_bytes(b"protected")
    _old_session(db_session, folder)
    monkeypatch.setattr("backend.services.storage_lifecycle.sqlite_database_path", lambda: database)
    rules = [{"target": "raw_frames", "disk_pct": 0}]

    for execute in (False, True):
        result = apply_policy(rules, cfg=cfg, db=db_session, execute=execute)
        assert result["candidates"] == []
    assert database.read_bytes() == b"protected"


def test_policy_rejects_changed_sessions_before_deleting(client, db_session, tmp_path, monkeypatch):
    cfg = _root_cfg(tmp_path)
    monkeypatch.setattr("backend.core.config.get_config", lambda: cfg)
    folder = tmp_path / "imports" / "first"
    folder.mkdir()
    (folder / "photo.jpg").write_bytes(b"x")
    _old_session(db_session, folder)
    body = {"rules": [{"target": "raw_frames", "disk_pct": 0}]}
    preview = client.post("/storage/apply-policy", json=body).json()
    [candidate] = preview["candidates"]
    assert candidate["session_name"] == "old" and candidate["session_id"]

    extra = tmp_path / "imports" / "second"
    extra.mkdir()
    (extra / "photo.jpg").write_bytes(b"y")
    _old_session(db_session, extra)
    body.update(execute=True, preview_id=preview["preview_id"])
    response = client.post("/storage/apply-policy", json=body)
    assert response.status_code == 422 and "not the same any more" in response.json()["detail"]
    assert folder.exists() and extra.exists()

    fresh = client.post("/storage/apply-policy", json={"rules": body["rules"]}).json()
    body["preview_id"] = fresh["preview_id"]
    result = client.post("/storage/apply-policy", json=body).json()
    assert len(result["executed"]["removed"]) == 2
    assert not folder.exists() and not extra.exists()
