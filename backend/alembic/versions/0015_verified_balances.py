"""Keep unavailable account values distinct from reported zero.

Do not rewrite historical amounts. Accounts imported before this change
need a fresh provider sync before we can rely on their balance or currency.
"""

import sqlalchemy as sa
from alembic import op

revision = "0015_verified_balances"
down_revision = "0014_snaptrade_holdings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.alter_column("accounts", "balance", existing_type=sa.Numeric(14, 2), nullable=True)
    op.alter_column("holdings", "market_value", existing_type=sa.Numeric(14, 2), nullable=True)
    op.add_column(
        "accounts",
        sa.Column("balance_verified", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    # Deliberately fail if a value is missing. Downgrading must not manufacture
    # zeros, delete accounts or rewrite the user's financial data.
    op.alter_column("accounts", "balance", existing_type=sa.Numeric(14, 2), nullable=False)
    op.alter_column("holdings", "market_value", existing_type=sa.Numeric(14, 2), nullable=False)
    op.drop_column("accounts", "balance_verified")
