"""Tests for the share links service and public viewer router."""

import asyncio
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

import backend.main as main
from backend.services.share_links import (
    SHARE_LINK_PREFIX,
    ShareToken,
    build_public_viewer_payload,
    create_share_token,
    hash_password,
    now_utc,
    parse_share_token,
)


@pytest.fixture
def enabled_pin_lock(monkeypatch):
    monkeypatch.setattr(
        main,
        "pin_lock_config",
        {"enabled": True, "pin_hash_env": "TEST_PIN_HASH", "session_ttl": 60},
    )
    monkeypatch.setenv("TEST_PIN_HASH", hash_password("1234"))
    main.app.state.pin_lock_sessions.clear()
    main.app.state.pin_unlock_attempts.clear()
    main.app.state.share_unlock_attempts.clear()
    yield
    main.app.state.pin_lock_sessions.clear()
    main.app.state.pin_unlock_attempts.clear()
    main.app.state.share_unlock_attempts.clear()


class TestShareTokenCreateAndParse:
    def test_roundtrip(self):
        token = create_share_token(42, session_id=7)
        assert token.startswith("")
        parsed = parse_share_token(token)
        assert parsed.reconstruction_id == 42
        assert parsed.session_id == 7
        assert not parsed.expired
        assert parsed.expires_at > time.time()
        assert parsed.expires_at <= time.time() + 7 * 24 * 3600 + 5

    def test_custom_expiry(self):
        token = create_share_token(1, expiry_s=60)
        parsed = parse_share_token(token)
        assert parsed.reconstruction_id == 1
        assert parsed.expires_at <= time.time() + 60 + 5

    def test_expired_token(self):
        token = create_share_token(1, expiry_s=-1)
        time.sleep(0.05)  # ensure we're past expiry
        with pytest.raises(ValueError, match="expired"):
            parse_share_token(token)

    def test_invalid_signature(self):
        token = create_share_token(1)
        # Tamper with the last byte
        prefix, sig = token.rsplit(".", 1)
        tampered = prefix + "." + sig[:-1] + ("1" if sig[-1] != "1" else "0")
        with pytest.raises(ValueError, match="signature"):
            parse_share_token(tampered)

    def test_malformed_token(self):
        with pytest.raises(ValueError, match="Malformed"):
            parse_share_token("not_a_valid_token")

    def test_empty_token(self):
        with pytest.raises(ValueError, match="Malformed"):
            parse_share_token("")

    def test_token_uniqueness(self):
        t1 = create_share_token(1)
        # Force different issued-at by sleeping past the second boundary,
        # or by using different reconstruction IDs.
        t2 = create_share_token(2)
        assert t1 != t2, "Different reconstruction IDs should produce different tokens"

    def test_share_token_dataclass(self):
        st = ShareToken(reconstruction_id=1, session_id=None, issued_at=0.0, expires_at=1.0)
        assert st.reconstruction_id == 1
        assert st.expired  # 1.0 is in the past


class TestTokenWithPrefix:
    def test_parse_with_prefix(self):
        raw = create_share_token(5)
        token_with_prefix = SHARE_LINK_PREFIX + raw
        # parse_share_token expects no prefix — router strips it
        parsed = parse_share_token(token_with_prefix[len(SHARE_LINK_PREFIX):])
        assert parsed.reconstruction_id == 5


class TestPublicViewerPayload:
    class FakeReconstruction:
        def __init__(self):
            self.id = 10
            self.session_id = 20
            self.status = "complete"
            self.frames_used = 100
            self.frames_registered = 90
            self.gaussian_count = 50000
            self.psnr = 32.5
            self.ssim = 0.95
            self.pointcloud_path = "/path/to/cloud.las"
            self.mesh_glb_path = "/path/to/mesh.glb"
            self.mesh_obj_path = None
            self.splat_path = "/path/to/splat.ply"
            self.splat_preview_path = None
            self.thumb_path = None
            self.completed_at = None

    def test_build_payload(self):
        rec = self.FakeReconstruction()
        payload = build_public_viewer_payload(rec, available=bool)
        assert payload["reconstruction_id"] == 10
        assert payload["session_id"] == 20
        assert payload["artifacts"]["mesh_glb"] == "/share/10/mesh?format=glb"
        assert payload["artifacts"]["mesh_obj"] is None
        assert payload["artifacts"]["pointcloud"] == "/share/10/pointcloud"
        assert payload["artifacts"]["splat"] == "/share/10/splat?lod=full"
        assert payload["artifacts"]["splat_preview"] is None
        assert payload["picture"] is None
        assert payload["finished_at"] is None
        assert "generated_at" not in payload  # it was the time of the request


class TestShareLinkCreateEndpoint:
    """Integration tests against the FastAPI test client."""

    def test_create_share_link_complete(self, client):
        # Setup: create a session with a completed reconstruction
        from backend.db.models import Reconstruction
        from backend.db.models import Session as SessionModel

        db = _db(client)
        session = SessionModel(name="ShareTest", folder_path="/tmp")
        db.add(session)
        db.commit()
        db.refresh(session)
        rec = Reconstruction(
            session_id=session.id,
            status="complete",
            frames_used=10,
            mesh_glb_path="/tmp/test.glb",
        )
        db.add(rec)
        db.commit()
        db.refresh(rec)

        # Create share link
        resp = client.post(f"/export/reconstructions/{rec.id}/share-link")
        assert resp.status_code in (200, 201)
        body = resp.json()
        assert "share_token" in body
        assert body["reconstruction_id"] == rec.id
        assert body["session_id"] == session.id
        assert body["share_token"].startswith(SHARE_LINK_PREFIX)

    def test_create_share_link_not_found(self, client):
        resp = client.post("/export/reconstructions/99999/share-link")
        assert resp.status_code == 404

    def test_create_share_link_not_complete(self, client):
        from backend.db.models import Reconstruction
        from backend.db.models import Session as SessionModel

        db = _db(client)
        session = SessionModel(name="PendingTest", folder_path="/tmp")
        db.add(session)
        db.commit()
        db.refresh(session)
        rec = Reconstruction(
            session_id=session.id, status="pending", frames_used=0
        )
        db.add(rec)
        db.commit()
        db.refresh(rec)

        resp = client.post(f"/export/reconstructions/{rec.id}/share-link")
        assert resp.status_code == 422


class TestPublicViewerEndpoint:
    def test_viewer_metadata_valid(self, client):
        from backend.db.models import Reconstruction
        from backend.db.models import Session as SessionModel

        db = _db(client)
        session = SessionModel(name="ViewTest", folder_path="/tmp")
        db.add(session)
        db.commit()
        db.refresh(session)
        rec = Reconstruction(
            session_id=session.id,
            status="complete",
            frames_used=5,
            frames_registered=5,
            gaussian_count=1000,
            psnr=30.0,
            ssim=0.9,
            mesh_glb_path="/tmp/glb",
        )
        db.add(rec)
        db.commit()
        db.refresh(rec)

        token = create_share_token(rec.id, rec.session_id)
        resp = client.get(f"/share/token/{SHARE_LINK_PREFIX}{token}")
        assert resp.status_code == 200
        body = resp.json()
        assert body["reconstruction_id"] == rec.id
        assert body["session_id"] == rec.session_id
        assert body["frames_used"] == 5

    def test_viewer_invalid_token(self, client):
        resp = client.get("/share/token/bad_token")
        assert resp.status_code == 403

    def test_viewer_not_complete(self, client):
        from backend.db.models import Reconstruction
        from backend.db.models import Session as SessionModel

        db = _db(client)
        session = SessionModel(name="NotReady", folder_path="/tmp")
        db.add(session)
        db.commit()
        db.refresh(session)
        rec = Reconstruction(
            session_id=session.id, status="failed", frames_used=0
        )
        db.add(rec)
        db.commit()
        db.refresh(rec)

        token = create_share_token(rec.id, rec.session_id)
        resp = client.get(f"/share/token/{SHARE_LINK_PREFIX}{token}")
        assert resp.status_code == 410

    def test_viewer_reconstruction_not_found(self, client):
        token = create_share_token(99999)
        resp = client.get(f"/share/token/{SHARE_LINK_PREFIX}{token}")
        assert resp.status_code == 404


class TestPublicDownloadEndpoints:
    def test_pointcloud_download_token_required(self, client):
        resp = client.get("/share/1/pointcloud?token=bad_token")
        assert resp.status_code == 403

    def test_splat_download_token_required(self, client):
        resp = client.get("/share/1/splat?token=bad_token")
        assert resp.status_code == 403

    def test_mesh_download_token_required(self, client):
        resp = client.get("/share/1/mesh?token=bad_token")
        assert resp.status_code == 403

    def test_pointcloud_token_mismatch(self, client):
        from backend.db.models import Reconstruction
        from backend.db.models import Session as SessionModel

        db = _db(client)
        session = SessionModel(name="Mismatch", folder_path="/tmp")
        db.add(session)
        db.commit()
        db.refresh(session)
        rec = Reconstruction(
            session_id=session.id, status="complete", frames_used=1
        )
        db.add(rec)
        db.commit()
        db.refresh(rec)

        # Token for reconstruction 1, request reconstruction 2
        token = create_share_token(rec.id)
        resp = client.get(f"/share/{rec.id + 1}/pointcloud?token={SHARE_LINK_PREFIX}{token}")
        assert resp.status_code == 403


class TestSecurityConstraints:
    """Verify no path traversal or arbitrary file exposure."""

    def test_token_no_filesystem_paths(self, client):
        """The public viewer payload must not expose filesystem paths."""
        from backend.db.models import Reconstruction
        from backend.db.models import Session as SessionModel

        db = _db(client)
        session = SessionModel(name="SecTest", folder_path="/tmp")
        db.add(session)
        db.commit()
        db.refresh(session)
        rec = Reconstruction(
            session_id=session.id,
            status="complete",
            frames_used=1,
            splat_path="/etc/passwd",
            mesh_glb_path="/etc/shadow",
        )
        db.add(rec)
        db.commit()
        db.refresh(rec)

        token = create_share_token(rec.id, rec.session_id)
        resp = client.get(f"/share/token/{SHARE_LINK_PREFIX}{token}")
        assert resp.status_code == 200
        body = resp.json()
        # Artifact URLs must be relative endpoints, not raw paths
        for url in body["artifacts"].values():
            if url is not None:
                assert "/etc/" not in url
                assert url.startswith("/share/")

    def test_no_arbitrary_dir_access(self):
        """_safe_artifact_access rejects paths outside exports/processed."""
        from fastapi import HTTPException

        from backend.routers.share_links import _safe_artifact_access

        with pytest.raises(HTTPException) as exc_info:
            _safe_artifact_access("/etc/passwd")
        assert exc_info.value.status_code == 403


class TestPersistedShareLinks:
    def _completed_reconstruction(self, client, *, pointcloud_path=None):
        from backend.db.models import Reconstruction
        from backend.db.models import Session as SessionModel

        db = _db(client)
        session = SessionModel(name="Persisted share", folder_path="/tmp")
        db.add(session)
        db.commit()
        rec = Reconstruction(
            session_id=session.id,
            status="complete",
            frames_used=2,
            pointcloud_path=str(pointcloud_path) if pointcloud_path else None,
        )
        db.add(rec)
        db.commit()
        db.refresh(rec)
        return rec

    def _create(self, client, rec, **body):
        response = client.post(f"/export/reconstructions/{rec.id}/share-link", json=body)
        assert response.status_code == 201
        return response.json()

    @pytest.mark.parametrize("state", ["new", "cached", "failed"])
    def test_only_link_creation_can_export_las(self, client, tmp_path, monkeypatch, state):
        from backend.core.config import get_config
        from backend.routers.reconstruction import downloads

        monkeypatch.setattr(get_config(), "exports_dir", str(tmp_path))
        rec = self._completed_reconstruction(client)
        folder = tmp_path / str(rec.id)
        folder.mkdir()
        splat = folder / "splat.ply"
        splat.write_bytes(b"ply")
        rec.splat_path = str(splat)
        rec.colmap_dir = str(tmp_path / "colmap")
        _db(client).commit()
        canonical = folder / "pointcloud.las"
        if state == "cached":
            canonical.write_bytes(b"LAS")
        calls = []

        def export(workspace, source, dest, *, laz_backend):
            calls.append((source, dest, laz_backend))
            if state == "failed":
                raise OSError("disk full")
            dest.write_bytes(b"LAS")

        monkeypatch.setattr(downloads, "_export_point_cloud", export)
        token = self._create(client, rec)["share_token"]
        expected = [] if state == "cached" else [(splat.resolve(), canonical.resolve(), False)]
        assert calls == expected
        metadata = client.get(f"/share/token/{token}").json()
        url = f"/share/{rec.id}/pointcloud"
        if state != "failed":
            assert metadata["artifacts"]["pointcloud"] == url
            assert client.get(url).content == b"LAS"
            canonical.unlink()
        else:
            assert metadata["artifacts"]["pointcloud"] is None

        assert client.get(f"/share/token/{token}").json()["artifacts"]["pointcloud"] is None
        assert client.get(url).status_code == 404
        legacy = create_share_token(rec.id)
        assert client.get(f"/share/token/{legacy}").json()["artifacts"]["pointcloud"] is None
        assert client.get(f"{url}?token={legacy}").status_code == 404
        assert calls == expected

    def test_viewer_omits_unsafe_or_unavailable_files(self, client, tmp_path, monkeypatch):
        from backend.core.config import get_config

        root = tmp_path / "exports"
        root.mkdir()
        monkeypatch.setattr(get_config(), "exports_dir", str(root))
        outside = tmp_path / "outside.las"
        outside.write_bytes(b"outside")
        rec = self._completed_reconstruction(client, pointcloud_path=outside)
        rec.mesh_glb_path = str(root / "missing.glb")
        rec.mesh_obj_path = str(root / "empty.obj")
        (root / "empty.obj").touch()
        _db(client).commit()
        for token in (self._create(client, rec)["share_token"], create_share_token(rec.id)):
            metadata = client.get(f"/share/token/{token}").json()
            assert set(metadata["artifacts"].values()) == {None}
        assert client.get(f"/share/{rec.id}/pointcloud").status_code == 403

    @pytest.mark.parametrize(
        ("url", "column"),
        [
            ("pointcloud", "pointcloud_path"),
            ("splat?lod=medium", "splat_medium_path"),
            ("mesh?format=obj", "mesh_obj_path"),
        ],
    )
    def test_missing_artifact_is_a_404_without_its_path(
        self, client, tmp_path, monkeypatch, url, column
    ):
        import backend.routers.share_links as share_router

        config = type("Cfg", (), {"exports_dir": str(tmp_path), "processed_dir": str(tmp_path)})
        monkeypatch.setattr(share_router, "get_config", lambda: config())
        rec = self._completed_reconstruction(client)
        token = self._create(client, rec)["share_token"]
        assert client.get(f"/share/token/{token}").status_code == 200

        never_made = client.get(f"/share/{rec.id}/{url}")
        assert never_made.status_code == 404
        assert "not available" in never_made.json()["detail"]

        artifact = tmp_path / "artifact.bin"
        setattr(rec, column, str(artifact))
        _db(client).commit()
        deleted = client.get(f"/share/{rec.id}/{url}")
        assert deleted.status_code == 404
        assert "not found on disk" in deleted.json()["detail"]
        assert str(tmp_path) not in deleted.text

        artifact.write_bytes(b"data")
        assert client.get(f"/share/{rec.id}/{url}").content == b"data"

    def test_password_failure_success_and_scoped_cookie(self, client):
        rec = self._completed_reconstruction(client)
        created = self._create(client, rec, password="correct horse battery staple")
        token = created["share_token"]

        assert client.get(f"/share/token/{token}").status_code == 401
        failed = client.post(f"/share/token/{token}/unlock", json={"password": "wrong"})
        assert failed.status_code == 403
        assert "set-cookie" not in failed.headers

        unlocked = client.post(
            f"/share/token/{token}/unlock", json={"password": "correct horse battery staple"}
        )
        assert unlocked.status_code == 204
        cookie = unlocked.headers["set-cookie"].lower()
        assert "httponly" in cookie
        assert "path=/share" in cookie
        assert "samesite=lax" in cookie
        assert "secure" not in cookie  # TestClient uses local HTTP.
        assert client.get(f"/share/token/{token}").status_code == 200

    def test_password_required_is_a_machine_readable_401(self, client):
        """The share viewer branches on this code, never on the message text (#952)."""
        from backend.routers.share_links import SHARE_PASSWORD_REQUIRED_CODE

        assert SHARE_PASSWORD_REQUIRED_CODE == "share_password_required"
        rec = self._completed_reconstruction(client)
        protected = self._create(client, rec, password="secret")
        response = client.get(f"/share/token/{protected['share_token']}")
        assert response.status_code == 401
        assert response.json() == {
            "detail": "Share link password required",
            "code": "share_password_required",
        }

        # Other refusals carry no password code, so the viewer shows them as errors.
        revoked = self._create(client, rec)
        client.post(
            f"/export/reconstructions/{rec.id}/share-links/{revoked['share_link_id']}/revoke"
        )
        gone = client.get(f"/share/token/{revoked['share_token']}")
        assert gone.status_code == 410
        assert "code" not in gone.json()

    def test_https_proxy_marks_unlock_cookie_secure(self, client):
        rec = self._completed_reconstruction(client)
        created = self._create(client, rec, password="secret")
        response = client.post(
            f"/share/token/{created['share_token']}/unlock",
            json={"password": "secret"},
            headers={"X-Forwarded-Proto": "https"},
        )
        assert response.status_code == 204
        assert "secure" in response.headers["set-cookie"].lower()

    def test_expiry_and_revocation_return_gone(self, client):
        from backend.db.models import ShareLink
        from backend.services.share_links import now_utc

        rec = self._completed_reconstruction(client)
        created = self._create(client, rec)
        db = _db(client)
        link = db.query(ShareLink).filter(ShareLink.id == created["share_link_id"]).first()
        link.expires_at = now_utc() - timedelta(seconds=1)
        db.commit()
        assert client.get(f"/share/token/{created['share_token']}").status_code == 410

        fresh = self._create(client, rec)
        revoked = client.post(
            f"/export/reconstructions/{rec.id}/share-links/{fresh['share_link_id']}/revoke"
        )
        assert revoked.status_code == 200
        assert revoked.json()["revoked_at"]
        assert client.get(f"/share/token/{fresh['share_token']}").status_code == 410

    def test_pin_lock_preserves_public_share_authorization_and_rate_limits(
        self, client, tmp_path, monkeypatch, enabled_pin_lock
    ):
        import backend.routers.share_links as share_router
        from backend.db.models import ShareLink

        exports_dir = tmp_path / "exports"
        exports_dir.mkdir()
        pointcloud = exports_dir / "cloud.las"
        pointcloud.write_bytes(b"LAS")
        monkeypatch.setattr(
            share_router,
            "get_config",
            lambda: type(
                "Cfg",
                (),
                {"exports_dir": str(exports_dir), "processed_dir": str(tmp_path / "processed")},
            )(),
        )
        assert client.post("/pin-lock/unlock", json={"pin": "1234"}).status_code == 204
        rec = self._completed_reconstruction(client, pointcloud_path=pointcloud)
        valid = self._create(client, rec)
        protected = self._create(client, rec, password="secret")
        expired = self._create(client, rec)
        revoked = self._create(client, rec)
        db = _db(client)
        db.query(ShareLink).filter(ShareLink.id == expired["share_link_id"]).one().expires_at = (
            now_utc() - timedelta(seconds=1)
        )
        revoked_link = db.query(ShareLink).filter(ShareLink.id == revoked["share_link_id"]).one()
        revoked_link.revoked_at = now_utc()
        db.commit()
        client.cookies.clear()

        assert client.get("/share/token/not-a-share-token").status_code == 403
        assert client.get(f"/share/token/{expired['share_token']}").status_code == 410
        assert client.get(f"/share/token/{revoked['share_token']}").status_code == 410
        assert client.get(f"/share/{rec.id}/pointcloud").status_code == 401
        assert client.get(f"/share/token/{valid['share_token']}").status_code == 200
        assert client.get(f"/share/{rec.id}/pointcloud").content == b"LAS"
        assert client.get(f"/share/token/{protected['share_token']}").status_code == 401

        for _ in range(5):
            assert client.post("/pin-lock/unlock", json={"pin": "wrong"}).status_code == 403
        unlocked = client.post(
            f"/share/token/{protected['share_token']}/unlock", json={"password": "secret"}
        )
        assert unlocked.status_code == 204
        assert client.get(f"/share/token/{protected['share_token']}").status_code == 200
        assert main.app.state.share_unlock_attempts == {}
        assert main.app.state.pin_unlock_attempts

    def test_artifact_access_uses_cookie_not_token_url(self, client, tmp_path, monkeypatch):
        import backend.routers.share_links as share_router

        exports_dir = tmp_path / "exports"
        exports_dir.mkdir()
        pointcloud = exports_dir / "cloud.las"
        pointcloud.write_bytes(b"LAS")
        monkeypatch.setattr(
            share_router,
            "get_config",
            lambda: type(
                "Cfg",
                (),
                {"exports_dir": str(exports_dir), "processed_dir": str(tmp_path / "processed")},
            )(),
        )
        rec = self._completed_reconstruction(client, pointcloud_path=pointcloud)
        created = self._create(client, rec, password="secret")
        assert client.get(f"/share/{rec.id}/pointcloud").status_code == 401
        client.post(
            f"/share/token/{created['share_token']}/unlock", json={"password": "secret"}
        )
        metadata = client.get(f"/share/token/{created['share_token']}")
        assert metadata.status_code == 200
        assert "token=" not in metadata.json()["artifacts"]["pointcloud"]
        artifact = client.get(metadata.json()["artifacts"]["pointcloud"])
        assert artifact.status_code == 200
        assert artifact.content == b"LAS"

    def test_cookie_cannot_access_another_reconstruction_artifact(
        self, client, tmp_path, monkeypatch
    ):
        import backend.routers.share_links as share_router

        exports_dir = tmp_path / "exports"
        exports_dir.mkdir()
        first = exports_dir / "first.las"
        second = exports_dir / "second.las"
        first.write_bytes(b"first")
        second.write_bytes(b"second")
        monkeypatch.setattr(
            share_router,
            "get_config",
            lambda: type(
                "Cfg",
                (),
                {"exports_dir": str(exports_dir), "processed_dir": str(tmp_path / "processed")},
            )(),
        )
        rec_a = self._completed_reconstruction(client, pointcloud_path=first)
        rec_b = self._completed_reconstruction(client, pointcloud_path=second)
        created = self._create(client, rec_a, password="secret")
        unlock = client.post(
            f"/share/token/{created['share_token']}/unlock", json={"password": "secret"}
        )
        assert unlock.status_code == 204
        assert client.get(f"/share/{rec_b.id}/pointcloud").status_code == 403

    def test_two_links_can_be_open_in_one_browser(self, client, tmp_path, monkeypatch):
        """A customer opens both links of a mail at once. Neither may lock the other out."""
        import backend.routers.share_links as share_router

        exports_dir = tmp_path / "exports"
        exports_dir.mkdir()
        cfg = {"exports_dir": str(exports_dir), "processed_dir": str(tmp_path / "processed")}
        monkeypatch.setattr(share_router, "get_config", lambda: SimpleNamespace(**cfg))
        recs, links = [], []
        for name, password in (("first", "secret"), ("second", None)):
            cloud = exports_dir / f"{name}.las"
            cloud.write_bytes(name.encode())
            recs.append(self._completed_reconstruction(client, pointcloud_path=cloud))
            links.append(self._create(client, recs[-1], password=password)["share_token"])

        client.post(f"/share/token/{links[0]}/unlock", json={"password": "secret"})
        assert client.get(f"/share/token/{links[1]}").status_code == 200

        assert client.get(f"/share/{recs[0].id}/pointcloud").content == b"first"
        assert client.get(f"/share/{recs[1].id}/pointcloud").content == b"second"
        assert client.get(f"/share/token/{links[0]}").status_code == 200  # no password again

        # Of two links to one run, the one that still works counts.
        ended = self._create(client, recs[1])
        client.get(f"/share/token/{ended['share_token']}")
        client.post(
            f"/export/reconstructions/{recs[1].id}/share-links/{ended['share_link_id']}/revoke"
        )
        assert client.get(f"/share/{recs[1].id}/pointcloud").content == b"second"

    def test_every_refusal_says_what_to_do(self, client):
        """These words are all that the person sees."""
        from backend.db.models import ShareLink

        db = _db(client)
        rec = self._completed_reconstruction(client)
        ended, revoked, unfinished = (self._create(client, rec) for _ in range(3))
        link = db.query(ShareLink).filter(ShareLink.id == ended["share_link_id"]).one()
        link.expires_at = now_utc() - timedelta(seconds=1)
        db.commit()
        client.post(
            f"/export/reconstructions/{rec.id}/share-links/{revoked['share_link_id']}/revoke"
        )

        def refusal(token):
            response = client.get(f"/share/token/{token}")
            assert response.status_code in (403, 410)
            return response.json()["detail"]

        words = [refusal(ended["share_token"]), refusal(revoked["share_token"]), refusal("nobody")]
        rec.status = "archived"
        db.commit()
        words.append(refusal(unfinished["share_token"]))
        assert [text.split(".")[0] for text in words] == [
            "This link has ended",
            "This link was taken back",
            "This link is not known here, or it has ended",
            "What this link showed is no longer here",
        ]
        assert all("sent it" in text for text in words)

    def test_owner_list_never_returns_bearer_or_password_hash(self, client):
        from backend.db.models import ShareLink

        rec = self._completed_reconstruction(client)
        created = self._create(client, rec, password="secret")
        db = _db(client)
        stored = db.query(ShareLink).filter(ShareLink.id == created["share_link_id"]).first()
        assert created["share_token"] not in stored.token_hash
        links = client.get(f"/export/reconstructions/{rec.id}/share-links")
        assert links.status_code == 200
        assert "share_token" not in links.text
        assert "password_hash" not in links.text
        assert created["share_token"] not in links.text

    def _pictured_run(self, client, tmp_path, monkeypatch):
        """A finished run with a scene and its picture, of a flight on 14 October."""
        from backend.core.config import get_config
        from backend.db.models import Image

        exports, processed = tmp_path / "exports", tmp_path / "processed"
        exports.mkdir()
        processed.mkdir()
        monkeypatch.setattr(get_config(), "exports_dir", str(exports))
        monkeypatch.setattr(get_config(), "processed_dir", str(processed))
        for name in ("cloud.las", "splat.ply", "splat_preview.ply"):
            (exports / name).write_bytes(name.encode())
        rec = self._completed_reconstruction(client, pointcloud_path=exports / "cloud.las")
        rec.splat_path = str(exports / "splat.ply")
        rec.splat_preview_path = str(exports / "splat_preview.ply")
        rec.thumb_path = str(processed / "splat_1.jpg")
        (processed / "splat_1.jpg").write_bytes(b"\xff\xd8\xff picture")
        rec.completed_at = datetime(2026, 10, 15, 9, 30, tzinfo=UTC)
        db = _db(client)
        db.add(Image(
            session_id=rec.session_id, filename="a.jpg", filepath="/a.jpg", usable=True,
            timestamp=datetime(2026, 10, 14, 12, 0), timestamp_has_zone=False,
        ))
        db.commit()
        return rec

    def test_a_new_link_tells_title_flight_date_scene_and_picture(
        self, client, tmp_path, monkeypatch
    ):
        rec = self._pictured_run(client, tmp_path, monkeypatch)
        created = self._create(client, rec, title="  North field  ")

        told = client.get(f"/share/token/{created['share_token']}").json()
        assert told["title"] == "North field"
        assert told["flown_at"] == "2026-10-14T12:00:00"  # local time, so without a zone
        assert told["finished_at"].startswith("2026-10-15T09:30:00")
        assert told["picture"] == f"/share/{rec.id}/picture"
        assert told["artifacts"]["splat"] == f"/share/{rec.id}/splat?lod=full"
        assert told["artifacts"]["splat_preview"] == f"/share/{rec.id}/splat?lod=preview"
        assert client.get(told["artifacts"]["splat_preview"]).content == b"splat_preview.ply"
        picture = client.get(told["picture"])
        assert picture.content == b"\xff\xd8\xff picture"
        assert picture.headers["content-type"] == "image/jpeg"
        assert picture.headers["cache-control"] == "private, no-cache"

        listed = client.get(f"/export/reconstructions/{rec.id}/share-links").json()
        assert [link["title"] for link in listed] == ["North field"]

    @pytest.mark.parametrize("body", [{}, {"title": None}, {"title": "   "}])
    def test_a_link_without_a_title_tells_neither_name_nor_flight_date(
        self, client, tmp_path, monkeypatch, body
    ):
        """The same holds for every link made before links had titles."""
        rec = self._pictured_run(client, tmp_path, monkeypatch)
        for token in (self._create(client, rec, **body)["share_token"], create_share_token(rec.id)):
            answer = client.get(f"/share/token/{token}")
            assert answer.json()["title"] is None
            assert answer.json()["flown_at"] is None
            assert "Persisted share" not in answer.text
            assert "2026-10-14" not in answer.text

    def test_a_title_has_at_most_200_characters(self, client):
        rec = self._completed_reconstruction(client)
        address = f"/export/reconstructions/{rec.id}/share-link"
        assert client.post(address, json={"title": "x" * 201}).status_code == 422
        assert client.post(address, json={"title": "x" * 200}).status_code == 201

    def test_the_picture_follows_password_and_end_of_the_link(
        self, client, tmp_path, monkeypatch
    ):
        from backend.db.models import ShareLink

        rec = self._pictured_run(client, tmp_path, monkeypatch)
        other = self._completed_reconstruction(client)
        created = self._create(client, rec, title="North field", password="secret")
        page, picture = f"/share/token/{created['share_token']}", f"/share/{rec.id}/picture"

        locked = client.get(page)
        assert locked.status_code == 401
        assert set(locked.json()) == {"detail", "code"}
        assert "North field" not in locked.text
        assert client.get(picture).status_code == 401

        client.post(f"{page}/unlock", json={"password": "secret"})
        assert client.get(page).json()["title"] == "North field"
        assert client.get(picture).status_code == 200
        assert client.get(f"/share/{other.id}/picture").status_code == 403

        db = _db(client)
        link = db.query(ShareLink).filter(ShareLink.id == created["share_link_id"]).one()
        end = link.expires_at
        link.expires_at = now_utc() - timedelta(seconds=1)
        db.commit()
        assert client.get(picture).status_code == 410
        link.expires_at = end
        db.commit()
        assert client.get(picture).status_code == 200
        client.post(f"/export/reconstructions/{rec.id}/share-links/{link.id}/revoke")
        assert client.get(picture).status_code == 410

    @pytest.mark.parametrize("stored", [None, "processed/../secret.jpg", "outside", "gone"])
    def test_the_picture_comes_from_processed_or_not_at_all(
        self, client, tmp_path, monkeypatch, stored
    ):
        rec = self._pictured_run(client, tmp_path, monkeypatch)
        (tmp_path / "secret.jpg").write_bytes(b"\xff\xd8\xff secret")
        rec.thumb_path = {
            "outside": str(tmp_path / "secret.jpg"),
            "gone": str(tmp_path / "processed" / "gone.jpg"),
        }.get(stored, stored)
        _db(client).commit()
        told = client.get(f"/share/token/{self._create(client, rec)['share_token']}").json()
        assert told["picture"] is None
        assert client.get(f"/share/{rec.id}/picture").status_code in (403, 404)

    def test_a_signed_link_opens_the_picture_with_its_token(self, client, tmp_path, monkeypatch):
        rec = self._pictured_run(client, tmp_path, monkeypatch)
        assert client.get(f"/share/{rec.id}/picture").status_code == 401
        assert client.get(f"/share/{rec.id}/picture?token={create_share_token(rec.id)}").is_success

    def test_legacy_signed_link_still_uses_token_query_for_artifacts(
        self, client, tmp_path, monkeypatch
    ):
        import backend.routers.share_links as share_router

        exports_dir = tmp_path / "exports"
        exports_dir.mkdir()
        pointcloud = exports_dir / "legacy.las"
        pointcloud.write_bytes(b"legacy")
        monkeypatch.setattr(
            share_router,
            "get_config",
            lambda: type(
                "Cfg",
                (),
                {"exports_dir": str(exports_dir), "processed_dir": str(tmp_path / "processed")},
            )(),
        )
        rec = self._completed_reconstruction(client, pointcloud_path=pointcloud)
        legacy = create_share_token(rec.id, rec.session_id)
        metadata = client.get(f"/share/token/{SHARE_LINK_PREFIX}{legacy}")
        assert metadata.status_code == 200
        assert metadata.json()["legacy_token_required"] is True
        artifact = client.get(f"/share/{rec.id}/pointcloud?token={SHARE_LINK_PREFIX}{legacy}")
        assert artifact.status_code == 200

    def test_second_process_refused_when_a_password_protected_share_exists(
        self, client, monkeypatch
    ):
        """#652 — the unlock throttle is process-local, so the guard must not be
        conditional on PIN lock, which is off by default."""
        from backend.services import job_queue

        assert not main.pin_lock_config["enabled"]
        rec = self._completed_reconstruction(client)
        self._create(client, rec, password="secret")

        monkeypatch.setattr(main, "configure_application_logging", lambda config: None)
        monkeypatch.setattr(main, "init_db", lambda: None)
        monkeypatch.setattr(job_queue, "start_worker", lambda: False)

        async def open_lifespan():
            async with main.lifespan(main.app):
                pass

        with pytest.raises(RuntimeError, match="single API process"):
            asyncio.run(open_lifespan())

    def test_only_live_password_protected_links_hold_the_contract(self, client):
        from backend.db.models import ShareLink

        rec = self._completed_reconstruction(client)
        self._create(client, rec)
        assert main._password_protected_share_exists() is False

        created = self._create(client, rec, password="secret")
        assert main._password_protected_share_exists() is True

        db = _db(client)
        link = db.query(ShareLink).filter(ShareLink.id == created["share_link_id"]).one()
        link.revoked_at = now_utc()
        db.commit()
        assert main._password_protected_share_exists() is False

    def test_password_protected_creation_refused_without_the_queue_lock(self, client):
        rec = self._completed_reconstruction(client)
        main.app.state.owns_job_queue = False
        try:
            refused = client.post(
                f"/export/reconstructions/{rec.id}/share-link", json={"password": "secret"}
            )
            assert refused.status_code == 409
            assert "single API process" in refused.json()["detail"]
            assert (
                client.post(f"/export/reconstructions/{rec.id}/share-link", json={}).status_code
                == 201
            )
        finally:
            main.app.state.owns_job_queue = True


class TestSigningKeyFile:
    """The HMAC signing key is a secret: never world-readable, never clobbered."""

    @pytest.fixture
    def key_path(self, tmp_path, monkeypatch):
        from backend.core.config import get_config

        monkeypatch.setattr(get_config(), "exports_dir", str(tmp_path / "exports"))
        return tmp_path / ".share_signing_key"

    def test_key_is_created_exclusively_with_owner_only_mode(self, key_path, monkeypatch):
        import os

        from backend.services import share_links

        real_open = os.open
        opened = []

        def recording_open(path, flags, mode=0o777, *args, **kwargs):
            if os.fspath(path) == os.fspath(key_path):
                opened.append((flags, mode))
            return real_open(path, flags, mode, *args, **kwargs)

        monkeypatch.setattr(os, "open", recording_open)
        key = share_links._signing_key()

        # The file is born 0o600 in a single exclusive create: there is no window in
        # which it exists with the umask's (usually world-readable) default mode.
        assert len(opened) == 1
        flags, mode = opened[0]
        assert flags & os.O_CREAT and flags & os.O_EXCL
        assert mode == 0o600
        assert len(key) == 64
        assert key_path.read_bytes() == key
        if os.name == "posix":
            assert key_path.stat().st_mode & 0o777 == 0o600

    def test_concurrent_create_keeps_the_first_writers_key(self, key_path, monkeypatch):
        from backend.services import share_links

        theirs = b"t" * 64
        real_token_bytes = share_links.secrets.token_bytes

        def race_then_generate(n):
            # Another process wins the create between our existence check and our write.
            key_path.write_bytes(theirs)
            return real_token_bytes(n)

        monkeypatch.setattr(share_links.secrets, "token_bytes", race_then_generate)
        assert share_links._signing_key() == theirs
        assert key_path.read_bytes() == theirs

    def test_existing_key_is_reused(self, key_path):
        from backend.services import share_links

        existing = b"e" * 64
        key_path.write_bytes(existing)
        assert share_links._signing_key() == existing
        token = create_share_token(3)
        assert parse_share_token(token).reconstruction_id == 3
        assert key_path.read_bytes() == existing

    def test_empty_key_file_is_refused(self, key_path, monkeypatch):
        from backend.services import share_links

        monkeypatch.setattr(share_links, "_SIGNING_KEY_READ_DELAY_S", 0)
        key_path.write_bytes(b"")
        with pytest.raises(RuntimeError, match="empty"):
            share_links._signing_key()


def _db(client):
    from backend.main import app

    return app.state.test_db_session
