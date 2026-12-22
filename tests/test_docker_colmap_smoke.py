"""The Docker COLMAP check must fail when COLMAP does; CI runs it for real in the image."""

import cv2
import pytest

from tools import docker_colmap_smoke as smoke


def _colmap(registered):
    def run(workspace, progress, _cancel):
        progress("feature extraction", 8.0)
        assert (workspace / "sparse").is_dir()
        views = [cv2.imread(str(path)) for path in sorted((workspace / "images").iterdir())]
        assert [view.shape for view in views] == [(600, 800, 3)] * smoke.VIEWS
        assert all((a != b).any() for a, b in zip(views, views[1:], strict=False))
        return registered

    return run


def test_every_view_registered_passes(monkeypatch, capsys):
    monkeypatch.setattr(smoke, "_run_colmap", _colmap(smoke.VIEWS))
    smoke.main()
    assert f"registered {smoke.VIEWS} of {smoke.VIEWS} views" in capsys.readouterr().out


@pytest.mark.parametrize("registered", [None, smoke.VIEWS - 1])
def test_a_missing_view_fails_the_check(monkeypatch, registered):
    monkeypatch.setattr(smoke, "_run_colmap", _colmap(registered))
    with pytest.raises(SystemExit, match="did not register every view"):
        smoke.main()
