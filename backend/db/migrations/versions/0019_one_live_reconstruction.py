"""allow one live reconstruction per session (#1007)

A partial unique index, so two start requests that arrive together cannot both
insert a live run. A database that already holds duplicates keeps the newest
(highest id) live run per session; older ones, and their queued jobs, are marked
failed, because refusing to start would leave no way to fix them in the UI.

Revision ID: 0019
Revises: 0018
Create Date: 2026-12-22
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0019"
down_revision: str | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_INDEX = "uq_reconstructions_live_session"
# Written out, not imported: a migration must not change when the code does.
_LIVE = "status IN ('pending', 'running_colmap', 'running_gsplat', 'running_remote', 'cancelling')"
_SUPERSEDED = (
    f"SELECT id FROM reconstructions WHERE {_LIVE} AND id NOT IN "
    f"(SELECT MAX(id) FROM reconstructions WHERE {_LIVE} GROUP BY session_id)"
)
_REASON = (
    "Marked failed during an upgrade: a newer run for this session was also live, "
    "and only one is allowed"
)


def _has_index(inspector) -> bool:
    return _INDEX in {index["name"] for index in inspector.get_indexes("reconstructions")}


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    if "reconstructions" not in tables or _has_index(inspector):
        return
    # Jobs first: the subquery stops matching once the rows are marked failed.
    if "job_queue" in tables:
        op.execute(
            sa.text(
                "UPDATE job_queue SET status = 'failed', error_msg = :reason, "
                "completed_at = CURRENT_TIMESTAMP WHERE job_type = 'reconstruction' "
                f"AND status IN ('pending', 'running') AND target_id IN ({_SUPERSEDED})"
            ).bindparams(reason=_REASON)
        )
    op.execute(
        sa.text(
            "UPDATE reconstructions SET status = 'failed', step = 'failed', "
            "error_msg = :reason, completed_at = CURRENT_TIMESTAMP "
            f"WHERE id IN ({_SUPERSEDED})"
        ).bindparams(reason=_REASON)
    )
    op.create_index(
        _INDEX, "reconstructions", ["session_id"], unique=True, sqlite_where=sa.text(_LIVE)
    )


def downgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if "reconstructions" in inspector.get_table_names() and _has_index(inspector):
        op.drop_index(_INDEX, table_name="reconstructions")
