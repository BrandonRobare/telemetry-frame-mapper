"""keep the measurement and saved window of each drive of a Tesla capture (#1055)

Revision ID: 0022
Revises: 0021
Create Date: 2026-12-24
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0022"
down_revision: str | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    if "sessions" not in tables or "tesla_drives" in tables:
        return
    op.create_table(
        "tesla_drives",
        sa.Column("session_id", sa.Integer(), nullable=False),
        sa.Column("digest", sa.String(), nullable=False),
        sa.Column("job_id", sa.Integer(), nullable=True),
        sa.Column("evidence", sa.LargeBinary(), nullable=True),
        sa.Column("alignments", sa.LargeBinary(), nullable=True),
        sa.Column("measurement", sa.String(), nullable=True),
        sa.Column("manifest_version", sa.Integer(), nullable=True),
        sa.Column("sync_version", sa.Integer(), nullable=True),
        sa.Column("window_start_us", sa.BigInteger(), nullable=True),
        sa.Column("window_end_us", sa.BigInteger(), nullable=True),
        sa.Column("window_report", sa.LargeBinary(), nullable=True),
        sa.Column("window_digest", sa.String(), nullable=True),
        sa.Column("window_measurement", sa.String(), nullable=True),
        sa.ForeignKeyConstraint(["session_id"], ["sessions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("session_id", "digest"),
    )


def downgrade() -> None:
    if "tesla_drives" in set(sa.inspect(op.get_bind()).get_table_names()):
        op.drop_table("tesla_drives")
