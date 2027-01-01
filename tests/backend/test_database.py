from __future__ import annotations

import logging
import os
import re
import runpy
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory

from backend.db import database as database_module
from backend.db.models import Reconstruction
from backend.db.session_search import install_session_search_schema
from backend.services.job_queue import LIVE_RECONSTRUCTION_STATUSES

DB_FIXTURES = Path(__file__).parent / "db"


def test_default_database_url_is_repo_rooted(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)

    expected = database_module.REPO_ROOT / "data" / "drone_mapping.db"

    assert database_module._default_database_url() == f"sqlite:///{expected.as_posix()}"


def test_frozen_bundle_uses_embedded_migrations_and_writable_working_data(
    monkeypatch, tmp_path
):
    bundle_root = tmp_path / "bundle"
    app_data = tmp_path / "app-data"
    app_data.mkdir()
    monkeypatch.setattr(database_module.sys, "frozen", True, raising=False)
    monkeypatch.setattr(database_module.sys, "_MEIPASS", str(bundle_root), raising=False)
    monkeypatch.chdir(app_data)

    assert database_module._alembic_ini_path() == bundle_root / "alembic.ini"
    assert database_module._default_database_url() == (
        f"sqlite:///{(app_data / 'data' / 'drone_mapping.db').as_posix()}"
    )


# --- where the database lives (#966) -----------------------------------------


def _install(tmp_path, monkeypatch, config: str = "data_dir: ./custom\n") -> tuple[Path, Path]:
    """A working folder with a config; returns its (configured, earlier default) database."""
    (tmp_path / "config.yaml").write_text(config, encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(database_module, "_runtime_root", lambda: tmp_path)
    return tmp_path / "custom" / "drone_mapping.db", tmp_path / "data" / "drone_mapping.db"


def _put(path: Path, content: bytes = b"database") -> None:
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(content)


def test_default_database_is_in_data_dir(tmp_path, monkeypatch):
    configured, _ = _install(tmp_path, monkeypatch)

    assert database_module._default_database() == (configured, None)
    assert database_module._default_database_url() == f"sqlite:///{configured.as_posix()}"
    assert not configured.parent.exists(), "looking must not create anything"


def test_existing_database_at_the_old_default_stays_in_use(tmp_path, monkeypatch):
    configured, earlier = _install(tmp_path, monkeypatch)
    _put(earlier)

    path, notice = database_module._default_database()

    assert path == earlier
    assert str(earlier) in notice and str(configured) in notice
    assert not configured.exists()


def test_old_default_database_wins_when_both_exist(tmp_path, monkeypatch):
    configured, earlier = _install(tmp_path, monkeypatch)
    _put(earlier)
    _put(configured)

    path, notice = database_module._default_database()

    assert path == earlier
    assert "not being used" in notice


def test_empty_file_at_the_old_default_is_not_a_database(tmp_path, monkeypatch):
    configured, earlier = _install(tmp_path, monkeypatch)
    _put(earlier, b"")

    assert database_module._default_database() == (configured, None)


def test_same_location_logs_nothing(tmp_path, monkeypatch):
    _, earlier = _install(tmp_path, monkeypatch, "data_dir: ./data\n")
    _put(earlier)

    assert database_module._default_database() == (earlier, None)


_BUNDLE_STARTUP = """
import logging, sys
sys.frozen, sys._MEIPASS = True, sys.argv[1]
logging.basicConfig(level="INFO", stream=sys.stdout)
from backend.db import database
from backend.services.artifact_backup import sqlite_database_path
database.init_db()
print("BACKUP", sqlite_database_path())
with database.engine.connect() as connection:
    print("ROWS", connection.exec_driver_sql("select name from sessions").scalars().all())
"""


def _start_bundle(folder: Path, **extra_env: str) -> str:
    env = {k: v for k, v in os.environ.items() if k != "DATABASE_URL"}
    env |= {"PYTHONPATH": str(database_module.REPO_ROOT), **extra_env}
    return subprocess.run(
        [sys.executable, "-c", _BUNDLE_STARTUP, str(database_module.REPO_ROOT)],
        cwd=folder, env=env, capture_output=True, text=True, check=True, timeout=120,
    ).stdout


def test_upgrade_with_a_custom_data_dir_keeps_the_old_database(tmp_path):
    """The app, Alembic, the pre-migration snapshot and backups must all agree."""
    config = tmp_path / "config.yaml"
    earlier = tmp_path / "data" / "drone_mapping.db"
    custom = tmp_path / "100% mine"
    earlier.parent.mkdir()
    _start_bundle(tmp_path)
    with sqlite3.connect(earlier) as db:
        db.execute("insert into sessions (name) values ('kept')")
        db.execute("update alembic_version set version_num = '0018'")
        db.execute(f"drop index {LIVE_INDEX}")
    db.close()
    config.write_text("data_dir: './100% mine'\n", encoding="utf-8")

    output = _start_bundle(tmp_path)

    assert f"BACKUP {earlier}" in output
    assert "ROWS ['kept']" in output
    assert "WARNING:backend.db.database:Using the existing database" in output
    assert list((earlier.parent / "pre-migration").glob("*.db"))
    assert not custom.exists()

    earlier.rename(tmp_path / "moved.db")
    output = _start_bundle(tmp_path)
    assert f"Creating a new database at {custom / 'drone_mapping.db'}" in output
    assert "ROWS []" in output

    override = tmp_path / "override.db"
    output = _start_bundle(tmp_path, DATABASE_URL=f"sqlite:///{override.as_posix()}")
    assert f"BACKUP {override}" in output
    assert "Using the existing database" not in output


@pytest.fixture
def isolated_engine(monkeypatch, tmp_path):
    """Bind backend.db.database's module-level `engine`/`DATABASE_URL` to an
    isolated temp SQLite file for the duration of a test, without reloading
    any modules.

    Reloading backend.db.database/backend.db.models would create brand new
    `Base`/model classes distinct from the ones already imported by
    backend.main and tests/conftest.py (e.g. the `get_db` function object
    used as an app.dependency_overrides key), breaking the rest of the test
    session. Monkeypatching just the `engine`/`DATABASE_URL` attributes in
    place keeps `Base`/model identity intact while still pointing init_db()
    at a throwaway database.
    """
    db_path = tmp_path / "isolated.db"
    db_url = f"sqlite:///{db_path.as_posix()}"
    isolated_engine = sa.create_engine(db_url, connect_args={"check_same_thread": False})

    @sa.event.listens_for(isolated_engine, "connect")
    def _enforce_foreign_keys(dbapi_connection, connection_record):
        # Same as the app's engine: migrations have to work with SQLite
        # enforcing foreign keys, because that is how they run in production.
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    monkeypatch.setattr(database_module, "DATABASE_URL", db_url)
    monkeypatch.setattr(database_module, "engine", isolated_engine)

    try:
        yield isolated_engine
    finally:
        isolated_engine.dispose()


def test_init_db_makes_the_folder_or_warns_about_the_database_in_use(
    isolated_engine, tmp_path, monkeypatch, caplog
):
    configured, earlier = _install(tmp_path, monkeypatch)
    monkeypatch.setattr(database_module, "_uses_default_database", True)
    monkeypatch.setattr(logging.getLogger("backend"), "propagate", True)
    caplog.set_level(logging.INFO, logger="backend.db.database")

    database_module._announce_default_database()
    assert configured.parent.is_dir()
    assert f"Creating a new database at {configured}" in caplog.text

    _put(earlier)
    database_module.init_db()  # last: Alembic's logging setup detaches caplog
    assert f"Using the existing database at {earlier}" in caplog.text


def test_init_db_creates_fresh_schema_and_stamps_head(isolated_engine):
    database_module.init_db()

    inspector = sa.inspect(isolated_engine)
    table_names = set(inspector.get_table_names())

    assert "reconstructions" in table_names
    assert "sessions" in table_names
    assert "alembic_version" in table_names

    with isolated_engine.connect() as conn:
        revision = conn.execute(sa.text("select version_num from alembic_version")).scalar()
    assert revision is not None


def test_init_db_upgrades_legacy_shimmed_db(isolated_engine):
    # Simulate a pre-Alembic database: build the full schema via create_all
    # (the old behavior), with no alembic_version table at all, then drop a
    # few of the columns that used to be patched on by the manual
    # ALTER TABLE shim.
    database_module.Base.metadata.create_all(bind=isolated_engine)

    shim_columns_to_drop = ["mesh_glb_path", "mesh_status", "flythrough_path"]
    # Drop job_queue table from the legacy schema since we're simulating
    # pre-job-queue state; the Alembic migration will recreate it properly.
    # The engine's NullPool (check_same_thread=False) makes it tricky to drop
    # across connections, so drop via a raw sqlite3 connection directly.
    db_path = str(isolated_engine.url).split("///")[1]
    raw_conn = sqlite3.connect(db_path)
    raw_conn.execute("DROP TABLE IF EXISTS job_queue")
    raw_conn.commit()
    raw_conn.close()
    with isolated_engine.begin() as conn:
        for col in shim_columns_to_drop:
            conn.execute(sa.text(f"ALTER TABLE reconstructions DROP COLUMN {col}"))

    inspector = sa.inspect(isolated_engine)
    existing_before = {col["name"] for col in inspector.get_columns("reconstructions")}
    for col in shim_columns_to_drop:
        assert col not in existing_before
    assert "alembic_version" not in inspector.get_table_names()

    database_module.init_db()

    inspector = sa.inspect(isolated_engine)
    existing_after = {col["name"] for col in inspector.get_columns("reconstructions")}
    for col in shim_columns_to_drop:
        assert col in existing_after
    assert "alembic_version" in inspector.get_table_names()


def _load_schema(engine, snapshot: str) -> None:
    """Create a database from a checked-in schema dump, bypassing the engine."""
    raw_conn = sqlite3.connect(engine.url.database)
    try:
        raw_conn.executescript((DB_FIXTURES / snapshot).read_text(encoding="utf-8"))
        if snapshot == "v2_0_2_schema.sql":
            # The original dump omitted all indexes. Restore only captured release
            # DDL, so new/missing current indexes still fail the schema contracts.
            raw_conn.executescript(
                (DB_FIXTURES / "v2_0_2_indexes.sql").read_text(encoding="utf-8")
            )
        raw_conn.commit()
    finally:
        raw_conn.close()


def _model_diff(engine) -> list:
    """What autogenerate would still have to change to reach the models."""

    def include(obj, name, type_, reflected, compare_to):
        # The FTS5 search index (0012) is raw SQLite DDL, not a mapped table.
        return not (type_ == "table" and name.startswith("session_search"))

    with engine.connect() as conn:
        context = MigrationContext.configure(conn, opts={"include_object": include})
        return compare_metadata(context, database_module.Base.metadata)


def _physical_schema(engine) -> dict:
    """Tables, columns, foreign keys and indexes exactly as SQLite reports them.

    Column order is left out on purpose: a later revision can only append a
    column, while create_all() puts it where the model declares it.
    """
    schema = {}
    with engine.connect() as conn:
        tables = conn.exec_driver_sql(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'alembic_version'"
        ).scalars()
        for table in tables.all():
            columns = {
                row[1]: tuple(row[2:])  # type, notnull, default, pk position
                for row in conn.exec_driver_sql(f"PRAGMA table_info('{table}')")
            }
            foreign_keys = sorted(
                tuple(row[2:])  # table, from, to, on_update, on_delete, match
                for row in conn.exec_driver_sql(f"PRAGMA foreign_key_list('{table}')")
            )
            indexes = set()
            for row in conn.exec_driver_sql(f"PRAGMA index_list('{table}')").all():
                name, unique, origin = row[1], row[2], row[3]
                indexed = tuple(
                    info[2] for info in conn.exec_driver_sql(f"PRAGMA index_info('{name}')")
                )
                # SQLite numbers the indexes behind UNIQUE constraints itself.
                if name.startswith("sqlite_autoindex_"):
                    name = None
                indexes.add((name, unique, origin, indexed))
            schema[table] = {
                "columns": columns,
                "foreign_keys": foreign_keys,
                "indexes": indexes,
            }
    return schema


def _fresh_schema(tmp_path) -> dict:
    """The schema init_db() gives a brand-new install (create_all + stamp)."""
    engine = sa.create_engine(f"sqlite:///{(tmp_path / 'fresh-reference.db').as_posix()}")
    try:
        database_module.Base.metadata.create_all(bind=engine)
        with engine.begin() as connection:
            install_session_search_schema(connection)
        return _physical_schema(engine)
    finally:
        engine.dispose()


# v2.0.0–v2.0.3 share the v2.0.2 fresh schema; v2.0.4–v2.0.5
# share the FK-index schema. v3.0.0 adds effective_splat_settings (0017).
LEGACY_SNAPSHOTS = [
    pytest.param("v1_0_0_schema.sql", id="v1.0.0-pre-projects"),
    pytest.param("v2_0_2_schema.sql", id="v2.0.0-through-v2.0.3"),
    pytest.param("v2_0_4_schema.sql", id="v2.0.4-through-v2.0.5"),
    pytest.param("v3_0_0_schema.sql", id="v3.0.0"),
]


@pytest.mark.parametrize("snapshot", LEGACY_SNAPSHOTS)
def test_legacy_upgrade_covers_every_model_column(isolated_engine, tmp_path, snapshot):
    """Each distinct shipped schema converges on the models and physical schema."""
    _load_schema(isolated_engine, snapshot)

    database_module.init_db()

    assert _model_diff(isolated_engine) == []
    assert _physical_schema(isolated_engine) == _fresh_schema(tmp_path)


class _Captured(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.WARNING)
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.messages.append(record.getMessage())


@pytest.fixture
def migration_warnings():
    """Warnings from env.py's migration logger.

    Captured on the logger itself: env.py's fileConfig() replaces the root
    handlers, caplog's included, as soon as a migration starts.
    """
    migration_logger = logging.getLogger("backend.db.migrations")
    handler = _Captured()
    migration_logger.addHandler(handler)
    try:
        yield handler.messages
    finally:
        migration_logger.removeHandler(handler)


def test_upgrade_reports_pre_existing_orphans_and_still_starts(
    isolated_engine, migration_warnings
):
    """v1.0.0 never enforced foreign keys, so its databases may hold orphaned rows."""
    _load_schema(isolated_engine, "v1_0_0_schema.sql")
    raw_conn = sqlite3.connect(isolated_engine.url.database)  # no FK enforcement, like v1.0.0
    try:
        raw_conn.execute("INSERT INTO sessions (id, name) VALUES (1, 'kept')")
        raw_conn.execute(
            "INSERT INTO images (id, session_id, filename, filepath) "
            "VALUES (1, 99, 'DJI_0099.JPG', 'imports/deleted/DJI_0099.JPG')"
        )
        raw_conn.commit()
    finally:
        raw_conn.close()

    database_module.init_db()

    assert database_module._at_migration_head(database_module._alembic_config())
    with isolated_engine.connect() as conn:
        assert conn.exec_driver_sql("SELECT id, session_id FROM images").all() == [(1, 99)]
    assert len(migration_warnings) == 1
    assert "found 1 row(s) that reference a missing row" in migration_warnings[0]
    assert "images -> sessions: 1" in migration_warnings[0]


@pytest.mark.parametrize("snapshot", LEGACY_SNAPSHOTS)
def test_populated_release_upgrade_keeps_data_and_matches_a_fresh_install(
    isolated_engine, tmp_path, migration_warnings, snapshot
):
    """Ordinary upgrades preserve rows, counts and references in every release schema."""
    _load_schema(isolated_engine, snapshot)
    with isolated_engine.begin() as conn:
        conn.exec_driver_sql("INSERT INTO sessions (id, name) VALUES (1, 'roof survey')")
        conn.exec_driver_sql(
            "INSERT INTO images (id, session_id, filename, filepath) "
            "VALUES (1, 1, 'DJI_0001.JPG', 'imports/roof/DJI_0001.JPG')"
        )
        conn.exec_driver_sql(
            "INSERT INTO session_frame_selections (session_id, image_id) VALUES (1, 1)"
        )
        conn.exec_driver_sql("INSERT INTO reconstructions (id, session_id) VALUES (1, 1)")
        if snapshot != "v1_0_0_schema.sql":
            conn.exec_driver_sql("INSERT INTO projects (id, name) VALUES (1, 'roof')")
            conn.exec_driver_sql("UPDATE sessions SET project_id = 1 WHERE id = 1")
            conn.exec_driver_sql(
                "INSERT INTO auto_import_records (fingerprint, source_path, session_id) "
                "VALUES ('roof-fingerprint', '/card/roof', 1)"
            )
            conn.exec_driver_sql(
                "INSERT INTO share_links (id, reconstruction_id, token_hash, expires_at) "
                "VALUES (1, 1, 'roof-token', '2030-01-01')"
            )
            conn.exec_driver_sql(
                "INSERT INTO share_link_unlock_sessions (share_link_id, token_hash, expires_at) "
                "VALUES (1, 'roof-unlock', '2030-01-01')"
            )
        inspector = sa.inspect(conn)
        original_columns = {
            table: ", ".join(column["name"] for column in inspector.get_columns(table))
            for table in inspector.get_table_names()
            if table != "alembic_version" and not table.startswith("session_search")
        }
        before = {
            table: conn.exec_driver_sql(f"SELECT {columns} FROM {table} ORDER BY rowid").all()
            for table, columns in original_columns.items()
        }

    database_module.init_db()

    assert migration_warnings == []  # clean data: the foreign-key check stays quiet
    assert _physical_schema(isolated_engine) == _fresh_schema(tmp_path)
    assert _model_diff(isolated_engine) == []
    with isolated_engine.connect() as conn:
        for table, columns in original_columns.items():
            assert conn.exec_driver_sql(
                f"SELECT {columns} FROM {table} ORDER BY rowid"
            ).all() == before[table], table
        expected_project = None if snapshot == "v1_0_0_schema.sql" else 1
        assert conn.exec_driver_sql("SELECT id, project_id FROM sessions").all() == [
            (1, expected_project)
        ]
        assert conn.exec_driver_sql("SELECT count(*) FROM images").scalar() == 1
        assert conn.exec_driver_sql("SELECT count(*) FROM session_frame_selections").scalar() == 1
        assert conn.exec_driver_sql("SELECT count(*) FROM reconstructions").scalar() == 1
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []


def test_fresh_upgrade_builds_the_same_schema_as_a_fresh_install(isolated_engine, tmp_path):
    """The frozen baseline plus every revision must equal create_all() of the models."""
    command.upgrade(database_module._alembic_config(), "head")

    assert _model_diff(isolated_engine) == []
    assert _physical_schema(isolated_engine) == _fresh_schema(tmp_path)


def test_downgrade_to_0004_and_back_keeps_a_populated_database(isolated_engine, tmp_path):
    """0010 and 0005 have to rebuild tables that other tables reference."""
    database_module.init_db()
    with isolated_engine.begin() as conn:
        conn.exec_driver_sql("INSERT INTO projects (id, name) VALUES (1, 'north field')")
        conn.exec_driver_sql("INSERT INTO sessions (id, name, project_id) VALUES (1, 'a', 1)")
        conn.exec_driver_sql("INSERT INTO sessions (id, name) VALUES (2, 'b')")
        conn.exec_driver_sql(
            "INSERT INTO images (id, session_id, filename, filepath) "
            "VALUES (1, 1, 'DJI_0001.JPG', 'imports/a/DJI_0001.JPG')"
        )
        conn.exec_driver_sql(
            "INSERT INTO session_frame_selections (session_id, image_id) VALUES (1, 1)"
        )
        conn.exec_driver_sql("INSERT INTO reconstructions (id, session_id) VALUES (1, 1)")
        conn.exec_driver_sql(
            "INSERT INTO reconstructions (id, session_id, parent_reconstruction_id) "
            "VALUES (2, 1, 1)"
        )
        conn.exec_driver_sql(
            "INSERT INTO reconstruction_frames (reconstruction_id, image_id) VALUES (2, 1)"
        )
    cfg = database_module._alembic_config()

    command.downgrade(cfg, "0004")

    inspector = sa.inspect(isolated_engine)
    assert "projects" not in inspector.get_table_names()
    assert "project_id" not in {c["name"] for c in inspector.get_columns("sessions")}
    assert inspector.get_foreign_keys("sessions") == []
    assert "parent_reconstruction_id" not in {
        c["name"] for c in inspector.get_columns("reconstructions")
    }
    with isolated_engine.connect() as conn:
        assert _revision(Path(isolated_engine.url.database)) == "0004"
        assert conn.exec_driver_sql("SELECT id FROM sessions ORDER BY id").scalars().all() == [
            1,
            2,
        ]
        # Rows that reference the rebuilt tables survive, cascading ones included.
        assert conn.exec_driver_sql("SELECT count(*) FROM images").scalar() == 1
        assert conn.exec_driver_sql("SELECT count(*) FROM session_frame_selections").scalar() == 1
        assert conn.exec_driver_sql("SELECT count(*) FROM reconstructions").scalar() == 2
        assert conn.exec_driver_sql("SELECT count(*) FROM reconstruction_frames").scalar() == 1

    command.upgrade(cfg, "head")

    assert _model_diff(isolated_engine) == []
    # Includes 0013/0014 unique indexes versus redundant UNIQUE constraints.
    assert _physical_schema(isolated_engine) == _fresh_schema(tmp_path)
    with isolated_engine.connect() as conn:
        assert conn.exec_driver_sql("SELECT id, project_id FROM sessions ORDER BY id").all() == [
            (1, None),
            (2, None),
        ]
        assert conn.exec_driver_sql("SELECT count(*) FROM session_frame_selections").scalar() == 1
        assert conn.exec_driver_sql("SELECT count(*) FROM reconstruction_frames").scalar() == 1
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []


def test_migrations_leave_foreign_key_enforcement_on(isolated_engine):
    """Migrations turn enforcement off to rebuild tables; pooled connections get it back."""
    _load_schema(isolated_engine, "v1_0_0_schema.sql")

    database_module.init_db()

    # Check out every pooled connection, the one the migrations used included.
    pooled = [isolated_engine.connect() for _ in range(max(1, isolated_engine.pool.checkedin()))]
    try:
        enforced = [c.exec_driver_sql("PRAGMA foreign_keys").scalar() for c in pooled]
    finally:
        for connection in pooled:
            connection.close()
    assert enforced == [1] * len(pooled)


# The FK columns revision 0016 indexes, and the columns it deliberately leaves
# alone (composite-PK leading columns, plus FKs nothing filters on).
FK_INDEXES = {
    "sessions": {"ix_sessions_project_id"},
    "images": {"ix_images_session_id"},
    "footprints": {"ix_footprints_image_id"},
    "flight_logs": {"ix_flight_logs_session_id"},
    "flight_log_points": {"ix_flight_log_points_flight_log_id"},
    "flight_entries": {"ix_flight_entries_session_id"},
    "session_log_entries": {"ix_session_log_entries_session_id"},
    "reconstructions": {
        "ix_reconstructions_session_id",
        "ix_reconstructions_parent_reconstruction_id",
    },
    "share_links": {"ix_share_links_reconstruction_id"},
    "annotations": {"ix_annotations_reconstruction_id"},
    "measurements": {"ix_measurements_reconstruction_id"},
    "defects": {"ix_defects_session_id"},
}


def _index_names(inspector, table: str) -> set[str]:
    return {index["name"] for index in inspector.get_indexes(table)}


def test_fresh_db_indexes_the_filtered_foreign_key_columns(isolated_engine):
    database_module.init_db()

    inspector = sa.inspect(isolated_engine)
    for table, expected in FK_INDEXES.items():
        assert expected <= _index_names(inspector, table), table


def test_legacy_upgrade_indexes_foreign_keys_and_replays_cleanly(isolated_engine):
    """A v2.0.2 database gains the FK indexes, and 0016 can be replayed over them."""
    schema = (
        Path(__file__).parent / "db" / "v2_0_2_schema.sql"
    ).read_text(encoding="utf-8")
    db_path = str(isolated_engine.url).split("///")[1]
    raw_conn = sqlite3.connect(db_path)
    try:
        raw_conn.executescript(schema)
        raw_conn.commit()
    finally:
        raw_conn.close()

    database_module.init_db()

    inspector = sa.inspect(isolated_engine)
    for table, expected in FK_INDEXES.items():
        assert expected <= _index_names(inspector, table), table

    # Rewind the stamp so 0016 runs a second time against a database that
    # already carries every index it creates: it must be a no-op, not a
    # "index already exists" failure.
    with isolated_engine.begin() as conn:
        conn.execute(sa.text("update alembic_version set version_num = '0015'"))

    database_module.init_db()

    inspector = sa.inspect(isolated_engine)
    for table, expected in FK_INDEXES.items():
        assert expected <= _index_names(inspector, table), table


def test_init_db_is_idempotent(isolated_engine):
    """Already-stamped installs retain their populated tables and physical schema."""
    database_module.init_db()
    with isolated_engine.begin() as conn:
        conn.exec_driver_sql("INSERT INTO sessions (id, name) VALUES (1, 'already at head')")
        conn.exec_driver_sql(
            "INSERT INTO auto_import_records (fingerprint, source_path, session_id) "
            "VALUES ('existing-claim', '/card/existing', 1)"
        )
    before = _all_rows(Path(isolated_engine.url.database))
    schema = _physical_schema(isolated_engine)

    database_module.init_db()

    assert _all_rows(Path(isolated_engine.url.database)) == before
    assert _physical_schema(isolated_engine) == schema
    assert database_module._at_migration_head(database_module._alembic_config())


# --- foreign-key rules for deletes (#945) -----------------------------------

V3_0_0_SCHEMA = Path(__file__).parent / "db" / "v3_0_0_schema.sql"

# Rows a v3.0.0 user can have: an auto-imported session, a dense re-run pair, and a
# comparison, plus every child table that references reconstructions. Reconstruction 11
# is only a re-run parent, 13 is only compared, and session 3 only holds an import claim,
# so each new rule can be exercised on its own after the upgrade.
V3_0_0_ROWS = """
    INSERT INTO sessions (id, name) VALUES (1, 'watched'), (2, 'surveyed'), (3, 'claim only');
    INSERT INTO images (id, session_id, filename, filepath) VALUES (1, 2, 'a.jpg', '/a.jpg');
    INSERT INTO auto_import_records (id, fingerprint, source_path, session_id)
        VALUES (1, 'fp-1', '/card/1', 1), (2, 'fp-3', '/card/3', 3);
    INSERT INTO reconstructions (id, session_id, status, splat_path) VALUES
        (10, 2, 'complete', '/exports/10/splat.ply'),
        (11, 2, 'complete', '/exports/11/splat.ply'),
        (13, 2, 'complete', '/exports/13/splat.ply');
    INSERT INTO reconstructions (id, session_id, parent_reconstruction_id, status)
        VALUES (12, 2, 11, 'complete');
    INSERT INTO reconstruction_frames (reconstruction_id, image_id) VALUES (10, 1), (12, 1);
    INSERT INTO annotations (reconstruction_id, label, lat, lon, alt_m) VALUES (10, 'pin', 1, 2, 3);
    INSERT INTO measurements (reconstruction_id, kind, points_json) VALUES (12, 'distance', '[]');
    INSERT INTO share_links (id, reconstruction_id, token_hash, expires_at)
        VALUES (1, 10, 'hash', '2030-01-01 00:00:00');
    INSERT INTO share_link_unlock_sessions (share_link_id, token_hash, expires_at)
        VALUES (1, 'unlock', '2030-01-01 00:00:00');
    INSERT INTO session_comparisons
        (id, session_a_id, session_b_id, reconstruction_a_id, reconstruction_b_id, status)
        VALUES (1, 2, 2, 10, 13, 'complete');
"""


def _enforce_foreign_keys(engine) -> None:
    """Turn enforcement on for every connection, exactly as the app's own engine does."""

    @sa.event.listens_for(engine, "connect")
    def _on_connect(dbapi_connection, connection_record):
        dbapi_connection.execute("PRAGMA foreign_keys=ON")


def _seed_v3_0_0(db_path: Path) -> None:
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(V3_0_0_SCHEMA.read_text(encoding="utf-8"))
        conn.execute("PRAGMA foreign_keys=ON")
        conn.executescript(V3_0_0_ROWS)
        conn.commit()
    finally:
        conn.close()


def _all_rows(db_path: Path) -> dict[str, list[tuple]]:
    conn = sqlite3.connect(db_path)
    try:
        tables = [
            name
            for (name,) in conn.execute(
                "select name from sqlite_master where type = 'table' "
                "and name not like 'sqlite_%' and name not like 'session_search%' "
                "and name != 'alembic_version'"
            )
        ]
        return {
            table: conn.execute(f"select * from {table} order by rowid").fetchall()
            for table in tables
        }
    finally:
        conn.close()


def _reflected_foreign_keys(inspector, table: str) -> list[tuple]:
    return sorted(
        (
            tuple(fk["constrained_columns"]),
            fk["referred_table"],
            (fk.get("options") or {}).get("ondelete"),
        )
        for fk in inspector.get_foreign_keys(table)
    )


def _model_foreign_keys(table: str) -> list[tuple]:
    return sorted(
        (tuple(column.name for column in fk.columns), fk.referred_table.name, fk.ondelete)
        for fk in database_module.Base.metadata.tables[table].foreign_key_constraints
    )


def test_fk_rule_migration_upgrades_a_v3_0_0_database_without_data_loss(isolated_engine):
    _enforce_foreign_keys(isolated_engine)
    db_path = Path(isolated_engine.url.database)
    _seed_v3_0_0(db_path)
    before = _all_rows(db_path)
    indexes_before = {
        table: _index_names(sa.inspect(isolated_engine), table)
        for table in ("reconstructions", "auto_import_records")
    }

    database_module.init_db()

    head = ScriptDirectory.from_config(database_module._alembic_config()).get_current_head()
    assert _revision(db_path) == head
    # Every row of every table survives, byte for byte. 0020 and 0024 each add an empty
    # column to images, 0025 one to share_links, and 0021 a source to sessions and an empty table.
    before["images"] = [(*row, None, None) for row in before["images"]]
    before["share_links"] = [(*row, None) for row in before["share_links"]]
    before["sessions"] = [(*row, "drone") for row in before["sessions"]]
    before["tesla_captures"] = []
    before["tesla_drives"] = []
    before["tesla_scenes"] = []
    assert _all_rows(db_path) == before
    inspector = sa.inspect(isolated_engine)
    for table in database_module.Base.metadata.tables:
        assert _reflected_foreign_keys(inspector, table) == _model_foreign_keys(table), table
    claim_columns = {c["name"]: c for c in inspector.get_columns("auto_import_records")}
    assert claim_columns["session_id"]["nullable"] is True
    indexes_before["reconstructions"].add(LIVE_INDEX)  # 0019
    for table, names in indexes_before.items():
        assert _index_names(inspector, table) == names, table

    with isolated_engine.connect() as conn:
        # The rebuild runs with enforcement off; the pooled connection must get it back.
        assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
        conn.exec_driver_sql("delete from sessions where id = 3")
        conn.exec_driver_sql("delete from reconstructions where id = 11")
        assert conn.exec_driver_sql(
            "select session_id from auto_import_records where id = 2"
        ).scalar() is None
        assert conn.exec_driver_sql(
            "select parent_reconstruction_id from reconstructions where id = 12"
        ).scalar() is None
        with pytest.raises(sa.exc.IntegrityError):
            conn.exec_driver_sql("delete from reconstructions where id = 13")
        conn.rollback()


def test_fk_rule_migration_replays_and_downgrades_cleanly(isolated_engine):
    _enforce_foreign_keys(isolated_engine)
    db_path = Path(isolated_engine.url.database)
    _seed_v3_0_0(db_path)
    database_module.init_db()
    upgraded = _all_rows(db_path)

    # Replaying the revision over a database that already has the rules is a no-op.
    with isolated_engine.begin() as conn:
        conn.execute(sa.text("update alembic_version set version_num = '0017'"))
    database_module.init_db()
    assert _all_rows(db_path) == upgraded

    # A detached import claim cannot satisfy the old NOT NULL column, so downgrading
    # drops it; every other row is kept.
    with isolated_engine.begin() as conn:
        conn.execute(sa.text("delete from sessions where id = 3"))
    command.downgrade(database_module._alembic_config(), "0017")

    inspector = sa.inspect(isolated_engine)
    assert _reflected_foreign_keys(inspector, "reconstructions") == sorted([
        (("parent_reconstruction_id",), "reconstructions", None),
        (("session_id",), "sessions", None),
    ])
    assert _reflected_foreign_keys(inspector, "auto_import_records") == [
        (("session_id",), "sessions", None)
    ]
    rows = _all_rows(db_path)
    assert [row[0] for row in rows["auto_import_records"]] == [1]
    assert rows["reconstructions"] == upgraded["reconstructions"]
    with isolated_engine.connect() as conn:
        assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1

    database_module.init_db()
    head = ScriptDirectory.from_config(database_module._alembic_config()).get_current_head()
    assert _revision(db_path) == head


# --- pre-migration snapshots (#680) -----------------------------------------


def _revision(db_path: Path) -> str | None:
    """Read alembic_version straight from a SQLite file, engine uninvolved."""
    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute(
            "select version_num from alembic_version"
        ).fetchone()
    except sqlite3.OperationalError:  # no alembic_version table at all
        return None
    finally:
        conn.close()
    return row[0] if row else None


def _rewind_to_pending(isolated_engine) -> Path:
    """Build a migrated database, then rewind its stamp so one revision is pending."""
    database_module.init_db()
    with isolated_engine.begin() as conn:
        conn.execute(sa.text("update alembic_version set version_num = '0015'"))
    return Path(isolated_engine.url.database)


def test_fresh_database_takes_no_pre_migration_snapshot(isolated_engine, tmp_path):
    database_module.init_db()

    assert not (tmp_path / "pre-migration").exists()


def test_database_at_head_takes_no_pre_migration_snapshot(isolated_engine, tmp_path):
    database_module.init_db()
    # Second startup against an up-to-date database: nothing to migrate, so
    # nothing to snapshot — an install that never migrates must not pay the
    # copy cost on every start.
    database_module.init_db()

    assert not (tmp_path / "pre-migration").exists()


def test_pending_migration_is_snapshotted_before_the_upgrade_runs(
    isolated_engine, tmp_path, monkeypatch
):
    db_path = _rewind_to_pending(isolated_engine)
    snapshot_dir = tmp_path / "pre-migration"
    seen: list[list[Path]] = []

    real_upgrade = database_module.command.upgrade

    def recording_upgrade(cfg, revision):
        seen.append(sorted(snapshot_dir.glob("*.db")) if snapshot_dir.exists() else [])
        return real_upgrade(cfg, revision)

    monkeypatch.setattr(database_module.command, "upgrade", recording_upgrade)

    database_module.init_db()

    # Ordering, not just existence: the snapshot was already on disk at the
    # moment alembic was asked to upgrade.
    assert len(seen) == 1
    assert len(seen[0]) == 1
    snapshot = seen[0][0]
    assert snapshot.parent == snapshot_dir
    # And it holds the pre-upgrade state, not a copy taken afterwards.
    assert _revision(snapshot) == "0015"
    assert _revision(db_path) not in (None, "0015")


def test_pre_migration_snapshots_keep_the_newest_and_evict_the_oldest(
    isolated_engine, tmp_path, monkeypatch
):
    import backend.core.config as config_module

    monkeypatch.setattr(
        config_module, "get_backup_config", lambda *args, **kwargs: {"pre_migration_keep": 2}
    )
    _rewind_to_pending(isolated_engine)
    snapshot_dir = tmp_path / "pre-migration"
    snapshot_dir.mkdir()
    # Timestamped names sort chronologically; oldest first.
    older = [snapshot_dir / f"isolated-2020010{n}T000000.000000Z.db" for n in (1, 2, 3)]
    for path in older:
        path.write_bytes(b"")

    database_module.init_db()

    remaining = sorted(snapshot_dir.glob("*.db"))
    assert len(remaining) == 2
    assert remaining[0] == older[-1]  # newest of the pre-existing copies survives
    assert remaining[1].name.startswith("isolated-")
    assert remaining[1] not in older  # the copy just taken
    assert not older[0].exists()
    assert not older[1].exists()


def test_failed_snapshot_blocks_startup_and_leaves_the_database_unmigrated(
    isolated_engine, tmp_path, monkeypatch
):
    from backend.services import artifact_backup

    db_path = _rewind_to_pending(isolated_engine)

    def full_disk(source, destination):
        raise OSError("No space left on device")

    monkeypatch.setattr(artifact_backup, "copy_sqlite_database", full_disk)

    with pytest.raises(RuntimeError) as excinfo:
        database_module.init_db()

    message = str(excinfo.value)
    assert "Could not snapshot the database before migrating it" in message
    assert "the app did not start" in message
    assert "No space left on device" in message
    # The migration must not have run behind the failed snapshot.
    assert _revision(db_path) == "0015"


@pytest.mark.parametrize("url", ["sqlite://", "sqlite+pysqlite:///:memory:"])
def test_database_url_accepts_sqlite(monkeypatch, url):
    monkeypatch.setenv("DATABASE_URL", url)
    namespace = runpy.run_path(str(Path(database_module.__file__)))
    configured_engine = namespace["engine"]
    try:
        with configured_engine.connect() as conn:
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
    finally:
        configured_engine.dispose()


@pytest.mark.parametrize("url", [
    "postgresql://user:secret@localhost/db",
    "postgresql+psycopg://user:secret@localhost/db",
    "mysql+pymysql://user:secret@localhost/db",
])
def test_database_url_rejects_other_backends_before_loading_drivers(monkeypatch, url):
    monkeypatch.setenv("DATABASE_URL", url)

    def unexpected_engine(*args, **kwargs):
        pytest.fail("Non-SQLite configuration must fail before creating an engine")

    monkeypatch.setattr(sa, "create_engine", unexpected_engine)
    with pytest.raises(ValueError, match="DATABASE_URL.*SQLite") as error:
        runpy.run_path(str(Path(database_module.__file__)))
    assert "secret" not in str(error.value)


# --- one live reconstruction per session (#1007) -----------------------------

LIVE_INDEX = "uq_reconstructions_live_session"


def test_fresh_db_allows_one_live_reconstruction_per_session(isolated_engine):
    database_module.init_db()

    assert LIVE_INDEX in _index_names(sa.inspect(isolated_engine), "reconstructions")
    with isolated_engine.connect() as conn:
        conn.exec_driver_sql("insert into sessions (id, name) values (1, 's')")
        insert = "insert into reconstructions (session_id, status) values (1, ?)"
        conn.exec_driver_sql(insert, ("complete",))
        conn.exec_driver_sql(insert, ("failed",))
        conn.exec_driver_sql(insert, ("running_remote",))
        with pytest.raises(sa.exc.IntegrityError):
            conn.exec_driver_sql(insert, ("cancelling",))


def test_live_index_matches_the_live_statuses_in_code(isolated_engine):
    """The index spells the statuses out in SQL, once in the model and once in 0019."""
    database_module.init_db()
    with isolated_engine.connect() as conn:
        migrated = conn.exec_driver_sql(
            "select sql from sqlite_master where name = ?", (LIVE_INDEX,)
        ).scalar_one()
    index = next(i for i in Reconstruction.__table__.indexes if i.name == LIVE_INDEX)
    in_model = str(index.dialect_options["sqlite"]["where"])

    for sql in (migrated, in_model):
        assert set(re.findall(r"'(\w+)'", sql)) == LIVE_RECONSTRUCTION_STATUSES


def test_upgrade_fails_older_duplicate_live_runs_and_replays_cleanly(isolated_engine):
    database_module.init_db()
    cfg = database_module._alembic_config()
    db_path = Path(isolated_engine.url.database)
    command.downgrade(cfg, "0018")
    assert LIVE_INDEX not in _index_names(sa.inspect(isolated_engine), "reconstructions")

    with isolated_engine.begin() as conn:
        conn.exec_driver_sql("insert into sessions (id, name) values (1, 'a'), (2, 'b')")
        conn.exec_driver_sql(
            "insert into reconstructions (id, session_id, status) values "
            "(1, 1, 'pending'), (2, 1, 'complete'), (3, 1, 'running_colmap'), "
            "(4, 1, 'cancelling'), (5, 2, 'running_gsplat')"
        )
        conn.exec_driver_sql(
            "insert into job_queue (id, job_type, target_id, status) values "
            "(1, 'reconstruction', 1, 'pending'), (2, 'reconstruction', 3, 'running'), "
            "(3, 'reconstruction', 4, 'running'), (4, 'reconstruction', 1, 'completed'), "
            "(5, 'mesh_export', 1, 'pending')"
        )
    before = _all_rows(db_path)

    database_module.init_db()

    with isolated_engine.connect() as conn:
        rows = dict(conn.exec_driver_sql("select id, status from reconstructions").all())
        jobs = dict(conn.exec_driver_sql("select id, status from job_queue").all())
        errors = dict(conn.exec_driver_sql("select id, error_msg from reconstructions").all())
    # The newest (highest id) live run per session survives; nothing else changes.
    assert rows == {1: "failed", 2: "complete", 3: "failed", 4: "cancelling", 5: "running_gsplat"}
    assert jobs == {1: "failed", 2: "failed", 3: "running", 4: "completed", 5: "pending"}
    assert errors[1] and errors[3] and errors[2] is None and errors[4] is None
    after = _all_rows(db_path)
    new = {"tesla_captures": 0, "tesla_drives": 0, "tesla_scenes": 0}  # since 0021
    counts = {t: len(r) for t, r in before.items()} | new
    assert {t: len(r) for t, r in after.items()} == counts
    assert LIVE_INDEX in _index_names(sa.inspect(isolated_engine), "reconstructions")

    # Replaying over a database that already has the index is a no-op.
    with isolated_engine.begin() as conn:
        conn.execute(sa.text("update alembic_version set version_num = '0018'"))
    database_module.init_db()
    assert _all_rows(db_path) == after

    command.downgrade(cfg, "0018")
    command.upgrade(cfg, "head")
    assert LIVE_INDEX in _index_names(sa.inspect(isolated_engine), "reconstructions")
    assert _all_rows(db_path) == after


def test_photo_zone_migration_keeps_existing_times_and_replays_cleanly(isolated_engine):
    database_module.init_db()
    cfg = database_module._alembic_config()
    db_path = Path(isolated_engine.url.database)
    command.downgrade(cfg, "0019")
    with isolated_engine.begin() as conn:
        conn.exec_driver_sql("insert into sessions (id, name) values (1, 'a')")
        conn.exec_driver_sql(
            "insert into images (id, session_id, filename, filepath, timestamp) "
            "values (1, 1, 'a.jpg', '/a.jpg', '2026-09-02 14:59:59.000000')"
        )
    before = _all_rows(db_path)["images"]

    database_module.init_db()
    assert _all_rows(db_path)["images"] == [(*row, None, None) for row in before]

    # Replaying over a database that already has the column is a no-op.
    with isolated_engine.begin() as conn:
        conn.execute(sa.text("update alembic_version set version_num = '0019'"))
    database_module.init_db()
    assert _all_rows(db_path)["images"] == [(*row, None, None) for row in before]

    command.downgrade(cfg, "0019")
    assert _all_rows(db_path)["images"] == before


@pytest.mark.parametrize(
    ("revision", "table"),
    [
        ("0002_flight_log_sync_gps_columns", "images"),
        ("0003_semantic_labels", "reconstructions"),
        ("0004_dji_flight_log_columns", "flight_logs"),
        ("0004_dji_flight_log_columns", "flight_log_points"),
        ("0025_share_link_title", "share_links"),
    ],
)
def test_column_migrations_fill_in_an_old_database(tmp_path, revision, table):
    """A database from before the column has the table without it, or lacks the table."""
    versions = database_module.REPO_ROOT / "backend/db/migrations/versions"
    migration = runpy.run_path(str(versions / f"{revision}.py"))
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'old.db'}")

    def columns(connection):
        return {column["name"] for column in sa.inspect(connection).get_columns(table)}

    with engine.begin() as connection, Operations.context(MigrationContext.configure(connection)):
        migration["upgrade"]()
        assert sa.inspect(connection).get_table_names() == []

        connection.execute(sa.text(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, name TEXT)"))
        connection.execute(sa.text(f"INSERT INTO {table} VALUES (1, 'kept')"))
        migration["upgrade"]()
        added = columns(connection) - {"id", "name"}
        assert added
        migration["upgrade"]()
        assert columns(connection) == {"id", "name"} | added

        migration["downgrade"]()
        assert columns(connection) == {"id", "name"}
        assert connection.execute(sa.text(f"SELECT * FROM {table}")).all() == [(1, "kept")]
    engine.dispose()


def test_tesla_source_migration_keeps_every_column_and_downgrades(isolated_engine):
    database_module.init_db()
    cfg = database_module._alembic_config()
    db_path = Path(isolated_engine.url.database)
    command.downgrade(cfg, "0020")
    with isolated_engine.begin() as conn:
        conn.exec_driver_sql("insert into projects (id, name) values (1, 'roof')")
        conn.exec_driver_sql(
            "insert into sessions (id, name, folder_path, import_mode, project_id, imported_at, "
            "photo_count, usable_count, notes, tags) values (7, 'a', 'imports/a', 'full', 1, "
            "'2026-09-02 14:59:59.000000', 1, 1, 'note', '[\"roof\"]')"
        )
        conn.exec_driver_sql(
            "insert into images (id, session_id, filename, filepath) "
            "values (3, 7, 'a.jpg', 'imports/a/a.jpg')"
        )
        conn.exec_driver_sql("insert into reconstructions (id, session_id) values (5, 7)")
    before = _all_rows(db_path)

    database_module.init_db()

    upgraded = _all_rows(db_path)
    assert upgraded["sessions"] == [(*row, "drone") for row in before["sessions"]]
    assert upgraded["tesla_captures"] == upgraded["tesla_drives"] == []
    assert upgraded["tesla_scenes"] == []
    assert upgraded["images"] == [(*row, None) for row in before["images"]]  # 0024
    for table in ("projects", "reconstructions"):
        assert upgraded[table] == before[table], table
    with isolated_engine.connect() as conn:
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []

    command.downgrade(cfg, "0020")
    after = _all_rows(db_path)
    assert not {"tesla_captures", "tesla_drives", "tesla_scenes"} & after.keys()
    for table in ("projects", "sessions", "images", "reconstructions"):
        assert after[table] == before[table], table
    database_module.init_db()
    assert _all_rows(db_path)["sessions"] == upgraded["sessions"]
