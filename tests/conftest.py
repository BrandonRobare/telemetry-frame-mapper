from __future__ import annotations

# ruff: noqa: E402, I001

import contextlib
import os
import shutil
import tempfile
import uuid
from dataclasses import replace
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from tests.classification import SHARED_DB_FIXTURES, classify, selected_areas
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

pytest_plugins = ["pytester"]

TEST_DB_URL_ENV = "PYTEST_DATABASE_URL"
TEST_DB_URL = os.environ.get(TEST_DB_URL_ENV)
if TEST_DB_URL is None:
    TEST_DB_DIR = Path(tempfile.mkdtemp(prefix=f"telemetry-frame-mapper-tests-{os.getpid()}-"))
    TEST_DB_PATH = TEST_DB_DIR / "test_drone_mapping.db"
    TEST_DB_URL = f"sqlite:///{TEST_DB_PATH.as_posix()}"
    os.environ[TEST_DB_URL_ENV] = TEST_DB_URL
    _owns_test_db_dir = True
else:
    TEST_DB_PATH = Path(TEST_DB_URL.removeprefix("sqlite:///"))
    TEST_DB_DIR = TEST_DB_PATH.parent
    _owns_test_db_dir = False
os.environ["DATABASE_URL"] = TEST_DB_URL

from backend.core.config import get_config
from backend.db.database import Base, get_db
from backend.main import app
from backend.services.reconstruction.state import clear_rec_logs


test_engine = create_engine(
    TEST_DB_URL,
    connect_args={"check_same_thread": False},
    poolclass=NullPool,
)
if test_engine.dialect.name == "sqlite":
    # The app's engine enforces foreign keys (backend/db/database.py); tests must too,
    # or a delete that fails in production on a foreign key passes here (#945).
    @event.listens_for(test_engine, "connect")
    def _enforce_sqlite_foreign_keys(dbapi_connection, connection_record):
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

TestSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)


# Every reconstruction module that reads get_config; a test that misses one reads real paths.
_RECONSTRUCTION_CONFIG_READERS = [
    f"backend.services.reconstruction.{name}.get_config"
    for name in ("colmap", "comparisons", "paths", "pipeline", "pointcloud")
]


@contextlib.contextmanager
def patch_reconstruction_config():
    """Yield one get_config mock installed in every reconstruction module that reads it."""
    mock = MagicMock()
    with contextlib.ExitStack() as stack:
        for target in _RECONSTRUCTION_CONFIG_READERS:
            stack.enter_context(patch(target, mock))
        yield mock


def set_reconstruction_config(monkeypatch, get_config):
    for target in _RECONSTRUCTION_CONFIG_READERS:
        monkeypatch.setattr(target, get_config)


_ROUTER_CONFIG_READERS = [
    f"backend.routers.reconstruction.{name}.get_config" for name in ("_common", "lifecycle")
]


@contextlib.contextmanager
def patch_router_config(new=None, **kwargs):
    """The same, for the reconstruction route modules."""
    mock = new if new is not None else MagicMock(**kwargs)
    with contextlib.ExitStack() as stack:
        for target in _ROUTER_CONFIG_READERS:
            stack.enter_context(patch(target, mock))
        yield mock


def set_router_config(monkeypatch, get_config):
    for target in _ROUTER_CONFIG_READERS:
        monkeypatch.setattr(target, get_config)


def override_get_db():
    db = TestSessionLocal()
    try:
        yield db
    finally:
        db.close()


@pytest.fixture(scope="session", autouse=True)
def dispose_test_database():
    yield
    test_engine.dispose()
    if _owns_test_db_dir:
        shutil.rmtree(TEST_DB_DIR, ignore_errors=True)


@pytest.fixture(scope="session")
def setup_test_db():
    from backend.db import models  # noqa: F401

    Base.metadata.drop_all(bind=test_engine)
    Base.metadata.create_all(bind=test_engine)
    app.dependency_overrides[get_db] = override_get_db
    yield
    app.dependency_overrides.pop(get_db, None)
    Base.metadata.drop_all(bind=test_engine)


@pytest.fixture
def db_session(setup_test_db):
    db = TestSessionLocal()
    app.state.test_db_session = db
    try:
        yield db
    finally:
        db.close()
        del app.state.test_db_session


@pytest.fixture(autouse=True)
def clean_tables(request):
    if not SHARED_DB_FIXTURES.intersection(request.fixturenames):
        yield
        return

    request.getfixturevalue("db_session")
    yield
    with TestSessionLocal() as db:
        for table in reversed(Base.metadata.sorted_tables):
            db.execute(table.delete())
        db.commit()


@pytest.fixture(scope="session")
def db_engine():
    return test_engine


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture(autouse=True)
def clean_reconstruction_logs():
    # Run logs are also saved to disk; keep them out of the real data folder. Not the
    # monkeypatch fixture: requesting it here would undo tests' patches after table cleanup.
    logs = TEST_DB_DIR / "data" / uuid.uuid4().hex
    with pytest.MonkeyPatch.context() as patch_:
        patch_.setattr(
            "backend.services.reconstruction.state.get_config",
            lambda: replace(get_config(), data_dir=str(logs)),
        )
        clear_rec_logs()
        yield
        clear_rec_logs()


def pytest_addoption(parser):
    parser.addoption("--area", default="", help="comma-separated hyphenated coverage areas")


def pytest_configure(config):
    selected_areas(config.getoption("--area"))


@pytest.hookimpl(tryfirst=True)
def pytest_collection_modifyitems(config, items):
    wanted = selected_areas(config.getoption("--area"))
    keep, deselected = [], []
    for item in items:
        area = classify(item, config.rootpath)
        (keep if not wanted or area in wanted else deselected).append(item)
    if deselected:
        config.hook.pytest_deselected(items=deselected)
        items[:] = keep
