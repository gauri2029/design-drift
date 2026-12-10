"""add pull_request to design_analyses

Revision ID: f1a2b3c4d5e6
Revises: b3448942ed4c
Create Date: 2026-12-09

Nullable, no backfill: no existing run has opened a pull request.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "f1a2b3c4d5e6"
down_revision: str | Sequence[str] | None = "b3448942ed4c"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "design_analyses",
        sa.Column("pull_request", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("design_analyses", "pull_request")
