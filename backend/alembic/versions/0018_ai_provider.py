"""Record which AI provider each user opted into, leaving prior choices unassigned."""

import sqlalchemy as sa
from alembic import op

revision = "0018_ai_provider"
down_revision = "0017_plaid_sync"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("ai_provider", sa.String(16), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "ai_provider")
