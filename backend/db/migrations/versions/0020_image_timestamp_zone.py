"""record whether a photo's time zone is known (#969)

Existing rows stay NULL and keep their stored times: which of them hold UTC and
which hold the camera's local time was never recorded.

Revision ID: 0020
Revises: 0019
Create Date: 2026-12-22
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0020"
down_revision: str | None = "0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_column() -> bool:
    inspector = sa.inspect(op.get_bind())
    return "images" in inspector.get_table_names() and "timestamp_has_zone" in {
        column["name"] for column in inspector.get_columns("images")
    }


def upgrade() -> None:
    if not _has_column():
        op.add_column("images", sa.Column("timestamp_has_zone", sa.Boolean(), nullable=True))


def downgrade() -> None:
    if _has_column():
        op.drop_column("images", "timestamp_has_zone")
