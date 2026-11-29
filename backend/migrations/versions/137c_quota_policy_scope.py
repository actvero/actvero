"""Store quota policy audiences; existing defaults and manual assignments retain their meaning."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "137c_quota_policy_scope"
down_revision = "136b_equal_department_membership"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("quota_policies", sa.Column("scope", postgresql.JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("quota_policies", "scope")
