"""keep each attempt to build a scene from a Tesla window (#1059)

Revision ID: 0023
Revises: 0022
Create Date: 2026-12-24
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0023"
down_revision: str | None = "0022"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    if "sessions" not in tables or "tesla_scenes" in tables:
        return
    op.create_table(
        "tesla_scenes",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("session_id", sa.Integer(), nullable=False),
        sa.Column("digest", sa.String(), nullable=False),
        sa.Column("job_id", sa.Integer(), nullable=True),
        sa.Column("folder", sa.String(), nullable=False),
        sa.Column("window_start_us", sa.BigInteger(), nullable=False),
        sa.Column("window_end_us", sa.BigInteger(), nullable=False),
        sa.Column("window_digest", sa.String(), nullable=False),
        sa.Column("step", sa.String(), nullable=True),
        sa.Column("progress_pct", sa.Float(), nullable=True),
        sa.Column("pictures", sa.Integer(), nullable=True),
        sa.Column("gaussian_count", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["session_id"], ["sessions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_tesla_scenes_session_id", "tesla_scenes", ["session_id"])


def downgrade() -> None:
    if "tesla_scenes" in set(sa.inspect(op.get_bind()).get_table_names()):
        op.drop_table("tesla_scenes")
