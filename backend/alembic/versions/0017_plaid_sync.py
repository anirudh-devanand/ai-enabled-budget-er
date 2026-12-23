"""Store per-Item Plaid sync state without changing existing connections."""

import sqlalchemy as sa
from alembic import op

revision = "0017_plaid_sync"
down_revision = "0016_assistant_privacy"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("bank_connections", sa.Column("plaid_item_id", sa.Text(), nullable=True))
    op.add_column("bank_connections", sa.Column("plaid_env", sa.String(16), nullable=True))
    op.add_column("bank_connections", sa.Column("plaid_institution_id", sa.Text(), nullable=True))
    op.add_column("bank_connections", sa.Column("plaid_cursor", sa.Text(), nullable=True))
    op.create_index("uq_bank_connections_plaid_item", "bank_connections", ["plaid_item_id"], unique=True)
    op.create_index(
        "uq_bank_connections_plaid_institution", "bank_connections",
        ["household_id", "plaid_env", "plaid_institution_id"], unique=True,
        postgresql_where=sa.text("status <> 'disconnected'"),
        sqlite_where=sa.text("status <> 'disconnected'"),
    )


def downgrade() -> None:
    op.drop_index("uq_bank_connections_plaid_institution", table_name="bank_connections")
    op.drop_index("uq_bank_connections_plaid_item", table_name="bank_connections")
    for name in ("plaid_cursor", "plaid_institution_id", "plaid_env", "plaid_item_id"):
        op.drop_column("bank_connections", name)
