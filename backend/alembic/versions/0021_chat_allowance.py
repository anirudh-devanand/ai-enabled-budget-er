"""Require separate chat consent and reserve requests against a shared ceiling."""

from alembic import op
import sqlalchemy as sa

revision = "0021_chat_allowance"
down_revision = "0020_native_auth_handoff"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("users", sa.Column("ai_chat_consent", sa.Boolean(), nullable=False, server_default=sa.false()))
    allowance = op.create_table(
        "chat_allowance",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=False),
        sa.Column("reserved_millis", sa.Integer(), nullable=False),
        sa.CheckConstraint("id = 1", name="one_chat_allowance"),
        sa.CheckConstraint("reserved_millis BETWEEN 0 AND 25000", name="chat_allowance_range"),
    )
    op.bulk_insert(allowance, [{"id": 1, "reserved_millis": 0}])


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT reserved_millis FROM chat_allowance WHERE id=1")) != 0:
        raise RuntimeError("Preserve the used AI allowance before downgrading")
    op.drop_table("chat_allowance")
    op.drop_column("users", "ai_chat_consent")
