"""The /reconstruction routes, one module per subresource."""

from fastapi import APIRouter

from . import (
    cleanup,
    downloads,
    flythrough,
    frame_selection,
    georeference,
    lifecycle,
    mesh,
    quality,
    runs,
    semantic,
)

router = APIRouter()
# Inclusion order is matching order.
for module in (
    runs,
    lifecycle,
    frame_selection,
    downloads,
    mesh,
    flythrough,
    semantic,
    georeference,
    cleanup,
    quality,
):
    router.include_router(module.router)
