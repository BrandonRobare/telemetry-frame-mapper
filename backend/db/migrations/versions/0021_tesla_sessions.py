"""add a capture source to sessions, and the private record of a Tesla capture (#1052)

Existing sessions become 'drone'; nothing else about them changes.

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-24
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0021"
down_revision: str | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_column(inspector) -> bool:
    return "source" in {column["name"] for column in inspector.get_columns("sessions")}


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    if "sessions" not in tables:
        return
    if not _has_column(inspector):
        op.add_column(
            "sessions", sa.Column("source", sa.String(), nullable=False, server_default="drone")
        )
    if "tesla_captures" not in tables:
        op.create_table(
            "tesla_captures",
            sa.Column("session_id", sa.Integer(), nullable=False),
            sa.Column("selection_json", sa.Text(), nullable=False),
            sa.Column("job_id", sa.Integer(), nullable=True),
            sa.Column("manifest", sa.LargeBinary(), nullable=True),
            sa.Column("schema_version", sa.Integer(), nullable=True),
            sa.Column("digest", sa.String(), nullable=True),
            sa.ForeignKeyConstraint(["session_id"], ["sessions.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("session_id"),
        )


def downgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    if "tesla_captures" in tables:
        op.drop_table("tesla_captures")
    if "sessions" in tables and _has_column(inspector):
        op.drop_column("sessions", "source")
