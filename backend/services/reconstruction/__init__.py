"""Reconstruction service: import from the submodule that owns the name."""

# Importing any submodule runs this, so the job handlers are always registered.
from backend.services.reconstruction import jobs  # noqa: F401
