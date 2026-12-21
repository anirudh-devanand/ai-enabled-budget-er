"""Per-user AI consent, activity ordering and household-specific categories."""

import sqlalchemy as sa
from alembic import op

revision = "0016_assistant_privacy"
down_revision = "0015_verified_balances"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "users", sa.Column("ai_enabled", sa.Boolean(), nullable=False, server_default=sa.false())
    )
    op.add_column(
        "conversations",
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.execute(
        "UPDATE conversations SET updated_at = COALESCE("
        "(SELECT MAX(created_at) FROM messages WHERE conversation_id = conversations.id), created_at)"
    )
    op.create_index("ix_conversations_updated_at", "conversations", ["updated_at"])
    op.add_column(
        "categories",
        sa.Column("household_id", sa.Uuid(), sa.ForeignKey("households.id", ondelete="CASCADE")),
    )
    op.create_index("ix_categories_household_id", "categories", ["household_id"])
    op.create_index(
        "uq_categories_household_name", "categories",
        ["household_id", sa.text("lower(name)")], unique=True,
    )


def downgrade() -> None:
    # Without ownership, private categories would become visible to everyone.
    if op.get_bind().scalar(sa.text("SELECT 1 FROM categories WHERE household_id IS NOT NULL LIMIT 1")):
        raise RuntimeError("Reassign custom categories before removing household ownership.")
    op.drop_index("uq_categories_household_name", table_name="categories")
    op.drop_index("ix_categories_household_id", table_name="categories")
    op.drop_column("categories", "household_id")
    op.drop_index("ix_conversations_updated_at", table_name="conversations")
    op.drop_column("conversations", "updated_at")
    op.drop_column("users", "ai_enabled")
