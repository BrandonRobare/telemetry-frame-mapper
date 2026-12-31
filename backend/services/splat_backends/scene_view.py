"""Where the picture of a finished scene is taken from: one rule for every trainer.

It follows the photo that looks most directly at what all photos look at, from as far away as
that photo was: a place the scene was trained for. Seen from straight above a scene looks like a
map, so the picture never looks down more steeply than 60 degrees.
"""

from __future__ import annotations

import numpy as np

from backend.services.colmap_io import ColmapModel, camera_center, qvec_to_rotmat

WIDTH, HEIGHT = 1600, 1200
_STEEPEST = np.radians(60)


def scene_view(model: ColmapModel) -> tuple[np.ndarray, float]:
    """The 4 x 4 world-to-camera matrix, and the focal length in pixels at WIDTH x HEIGHT.

    Raises ValueError when the photos do not say where to look from.
    """
    n = len(model.images)
    if n < 2:
        raise ValueError("A picture of a scene needs at least two placed photos.")
    turns = np.array([qvec_to_rotmat(image.qvec) for image in model.images])
    places = np.array([camera_center(image) for image in model.images])
    right, down, ahead = turns[:, 0], turns[:, 1], turns[:, 2]
    middle_point = np.median(model.points_xyz, axis=0)
    points = model.points_xyz - middle_point
    flat = np.cov(points.clip(*np.percentile(points, [5, 95], axis=0)).T)
    flat /= np.trace(flat)

    # A level camera's side lies along the horizon. One held upright has its top there instead.
    up = min(
        (np.linalg.eigh(axis.T @ axis / n + 0.05 * flat) for axis in (right, down)),
        key=lambda found: found[0][0],
    )[1][:, 0]
    up = up * np.sign((-(down + ahead) @ up).sum())

    # The point all photos look at. What they leave open, such as how far along when all of them
    # look the same way, the points settle.
    across = np.eye(3) - ahead[:, :, None] * ahead[:, None, :]
    middle = np.linalg.solve(
        across.sum(0) + 0.2 * n * np.eye(3),
        np.einsum("nij,nj->i", across, places) + 0.2 * n * middle_point,
    )
    to_middle = middle - places
    far = np.linalg.norm(to_middle, axis=1)
    best = int(np.argmax((to_middle * ahead).sum(1) / far))
    away, distance = -to_middle[best] / far[best], far[best]
    if away @ up > np.sin(_STEEPEST):
        top = -down[best] + (down[best] @ up) * up
        away = up * np.sin(_STEEPEST) - top / np.linalg.norm(top) * np.cos(_STEEPEST)

    camera = model.cameras[model.images[best].camera_id]
    fx, fy = camera.params[0], camera.params[1 if camera.model == "PINHOLE" else 0]
    focal = float(max(fx * WIDTH / camera.width, fy * HEIGHT / camera.height))
    # Far enough back for the shorter side of the ground the photos cover.
    covered = np.linalg.eigvalsh(np.cov((places + ahead * distance).T))[1]
    distance = max(distance, 1.4 * np.sqrt(max(covered, 0.0)) * focal / (HEIGHT / 2))

    side = np.cross(up, away)
    side /= np.linalg.norm(side)
    view = np.eye(4)
    view[:3, :3] = side, np.cross(-away, side), -away
    view[:3, 3] = -view[:3, :3] @ (middle + away * distance)
    if not np.isfinite(view).all():
        raise ValueError("The photos do not say where to take a picture of the scene from.")
    return view, focal
