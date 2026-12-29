"""record which photo heights are above sea level (#1210)

Existing rows stay NULL and keep their footprints: where their height came from was
never recorded.

Revision ID: 0024
Revises: 0023
Create Date: 2026-12-29
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0024"
down_revision: str | None = "0023"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_column() -> bool:
    inspector = sa.inspect(op.get_bind())
    return "images" in inspector.get_table_names() and "photo_altitude_is_msl" in {
        column["name"] for column in inspector.get_columns("images")
    }


def upgrade() -> None:
    if not _has_column():
        op.add_column("images", sa.Column("photo_altitude_is_msl", sa.Boolean(), nullable=True))


def downgrade() -> None:
    if _has_column():
        op.drop_column("images", "photo_altitude_is_msl")
