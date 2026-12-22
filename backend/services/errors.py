"""Service failures that a router maps to a specific HTTP status."""


class NotFoundError(ValueError):
    """The requested record does not exist (404)."""


class AlreadyRunningError(ValueError):
    """The same work is already queued or running (409)."""
