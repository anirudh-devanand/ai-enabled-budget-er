"""Pair a browser OAuth challenge with Expo Go and track TOTP consumption."""

import sqlalchemy as sa
from alembic import op

revision = "0020_native_auth_handoff"
down_revision = "0019_budget_plan"
branch_labels = None
depends_on = None

table = "mfa_login_challenges"
idx = "ix_mfa_login_challenges_handoff_hash"


def upgrade() -> None:
    op.add_column(table, sa.Column("handoff_eligible", sa.Boolean()))
    op.add_column(table, sa.Column("handoff_hash", sa.String(64)))
    op.create_index(idx, table, ["handoff_hash"], unique=True)
    op.add_column("users", sa.Column("last_totp_step", sa.BigInteger()))
    op.create_table(
        "google_login_nonces",
        sa.Column("nonce_hash", sa.String(64), primary_key=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False, index=True),
    )


def downgrade() -> None:
    op.drop_table("google_login_nonces")
    op.drop_column("users", "last_totp_step")
    op.drop_index(idx, table_name=table)
    op.drop_column(table, "handoff_hash")
    op.drop_column(table, "handoff_eligible")
