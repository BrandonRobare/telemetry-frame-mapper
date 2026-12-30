"""Where the picture of a finished scene is taken from."""

from __future__ import annotations

from dataclasses import replace

import numpy as np
import pytest

from backend.services.colmap_io import (
    ColmapCamera,
    ColmapImage,
    ColmapModel,
    camera_center,
    qvec_to_rotmat,
)
from backend.services.splat_backends.scene_view import HEIGHT, WIDTH, scene_view
from backend.services.tesla.scene_input import _quaternion

UP = np.array([0.0, 0.0, 1.0])


def _model(places, targets, ground, top=(0.0, 1.0, 0.0)) -> ColmapModel:
    """Photos of 4000 x 3000 px taken at ``places`` and looking at ``targets``."""
    images = []
    for number, (place, target) in enumerate(zip(places, targets, strict=True), 1):
        ahead = (target - place) / np.linalg.norm(target - place)
        right = np.cross(ahead, top)
        right /= np.linalg.norm(right)
        turn = np.stack([right, np.cross(ahead, right), ahead])
        images.append(
            ColmapImage(number, np.array(_quaternion(turn)), -turn @ place, 1, f"{number:03}.jpg")
        )
    camera = ColmapCamera(1, "PINHOLE", 4000, 3000, np.array([2900.0, 2900.0, 2000.0, 1500.0]))
    return ColmapModel({1: camera}, images, ground, np.zeros((len(ground), 3), np.uint8))


def _survey() -> ColmapModel:
    """Photos straight down from 50 m, in a grid."""
    east, north = np.meshgrid(np.arange(-36, 37, 12.0), np.arange(-24, 25, 12.0))
    places = np.stack([east.ravel(), north.ravel(), np.full(east.size, 50.0)], axis=1)
    ground = np.random.default_rng(1).uniform((-60, -45, 0), (60, 45, 3), (3000, 3))
    return _model(places, places - (0, 0, 50), ground)


def _circle() -> ColmapModel:
    """Photos around a roof, looking about 31 degrees down."""
    angles = np.linspace(0, 2 * np.pi, 24, endpoint=False)
    places = np.stack([30 * np.cos(angles), 30 * np.sin(angles), np.full(24, 20.0)], axis=1)
    ground = np.random.default_rng(2).uniform((-15, -15, 0), (15, 15, 4), (3000, 3))
    return _model(places, np.tile((0.0, 0.0, 2.0), (24, 1)), ground, top=UP)


def _turned(model: ColmapModel):
    """The same flight in other axes, at another scale: COLMAP chooses both. And how it moved."""
    rng = np.random.default_rng(3)
    turn, _ = np.linalg.qr(rng.normal(size=(3, 3)))
    turn *= np.sign(np.linalg.det(turn))

    def move(points):
        return 0.13 * np.asarray(points) @ turn.T + (4.0, -7.0, 2.0)

    images = []
    for image in model.images:
        rotation = qvec_to_rotmat(image.qvec) @ turn.T
        shift = -rotation @ move(camera_center(image))
        images.append(replace(image, qvec=np.array(_quaternion(rotation)), tvec=shift))
    return replace(model, images=images, points_xyz=move(model.points_xyz)), move


@pytest.fixture(params=["as flown", "turned"])
def lie(request):
    """A flight as it is, or in COLMAP's own axes."""
    return _turned if request.param == "turned" else lambda model: (model, np.asarray)


def _pixels(found: tuple[np.ndarray, float], world: np.ndarray) -> np.ndarray:
    view, focal = found
    x, y, z = (np.atleast_2d(world) @ view[:3, :3].T + view[:3, 3]).T
    assert (z > 0).all()  # in front of the camera
    return np.stack([focal * x / z + WIDTH / 2, focal * y / z + HEIGHT / 2], axis=1)


def _degrees_down(view: np.ndarray, move) -> float:
    up = move((0.0, 0.0, 1.0)) - move((0.0, 0.0, 0.0))
    return float(np.degrees(np.arcsin(-view[2, :3] @ up / np.linalg.norm(up))))


def test_a_survey_from_above_is_shown_at_an_angle(lie):
    model, move = lie(_survey())
    found = scene_view(model)
    assert _degrees_down(found[0], move) == pytest.approx(60, abs=1)
    # The ground the photos looked at is in the picture.
    corners = _pixels(found, move([(-24, -16, 0), (24, -16, 0), (-24, 16, 0), (24, 16, 0)]))
    assert ((corners > 0) & (corners < (WIDTH, HEIGHT))).all()


def test_a_flight_around_a_spot_is_shown_as_its_photos_saw_it(lie):
    model, move = lie(_circle())
    view, focal = scene_view(model)
    assert _degrees_down(view, move) == pytest.approx(31, abs=5)
    assert focal == pytest.approx(2900 * WIDTH / 4000)  # the photos' own lens
    place = -view[:3, :3].T @ view[:3, 3]
    nearest = min(np.linalg.norm(place - camera_center(image)) for image in model.images)
    across = np.linalg.norm(move((30.0, 0.0, 0.0)) - move((-30.0, 0.0, 0.0)))
    assert nearest < 0.1 * across


@pytest.mark.parametrize("flight", [_survey, _circle])
def test_the_ground_is_in_the_middle_and_the_right_way_up(flight, lie):
    model, move = lie(flight())
    middle, above = _pixels(scene_view(model), move([(0.0, 0.0, 1.0), (0.0, 0.0, 6.0)]))
    assert np.abs(middle - (WIDTH / 2, HEIGHT / 2)).max() < 0.15 * WIDTH
    assert above[1] < middle[1] - 20
    assert abs(above[0] - middle[0]) < 10


def test_one_photo_is_not_enough():
    model = _circle()
    with pytest.raises(ValueError):
        scene_view(replace(model, images=model.images[:1]))
