"""Responses for failures whose text was not written for the client."""

import logging
import uuid

from fastapi import HTTPException

logger = logging.getLogger(__name__)


def unexpected_error(status_code: int, summary: str) -> HTTPException:
    """Log the exception being handled and return a response that names only its log id.

    Exception text can carry server paths and internals. Call this inside ``except``.
    """
    error_id = uuid.uuid4().hex[:12]
    logger.exception("%s (error id %s)", summary, error_id)
    return HTTPException(
        status_code=status_code, detail=f"{summary}; see the server log for error id {error_id}"
    )
