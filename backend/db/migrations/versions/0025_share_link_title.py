"""keep the title a share link was made with (#1259)

Links made before stay NULL: they were shared without a name.

Revision ID: 0025
Revises: 0024
Create Date: 2026-12-31
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0025"
down_revision: str | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _columns() -> set[str] | None:
    inspector = sa.inspect(op.get_bind())
    if "share_links" not in inspector.get_table_names():
        return None
    return {column["name"] for column in inspector.get_columns("share_links")}


def upgrade() -> None:
    columns = _columns()
    if columns is not None and "title" not in columns:
        op.add_column("share_links", sa.Column("title", sa.String(), nullable=True))


def downgrade() -> None:
    if "title" in (_columns() or ()):
        op.drop_column("share_links", "title")
