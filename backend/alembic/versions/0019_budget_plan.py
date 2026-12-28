"""Keep labelled budget branches, available funds and revision per month."""

import sqlalchemy as sa
from alembic import op

revision = "0019_budget_plan"
down_revision = "0018_ai_provider"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("budget_periods", sa.Column("planned_amount", sa.Numeric(14, 2)))
    op.add_column("budget_periods", sa.Column("allocations", sa.JSON()))
    op.add_column("budget_periods", sa.Column("revision", sa.Uuid()))


def downgrade() -> None:
    op.drop_column("budget_periods", "revision")
    op.drop_column("budget_periods", "allocations")
    op.drop_column("budget_periods", "planned_amount")
