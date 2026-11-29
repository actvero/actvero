"""Track ownership of Casdoor directory changes separately from manual assignments."""

import sqlalchemy as sa
from alembic import op

revision = "140_casdoor_directory"
down_revision = "139_enterprise_login"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("memberships", sa.Column("directory_scope", sa.String(64)))
    op.add_column("departments", sa.Column("directory_scope", sa.String(64)))
    op.add_column("departments", sa.Column("directory_key", sa.String(100)))
    op.create_unique_constraint(
        "uq_department_directory_key",
        "departments",
        ["tenant_id", "directory_scope", "directory_key"],
    )
    op.add_column(
        "department_members",
        sa.Column("directory_managed", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    op.drop_column("department_members", "directory_managed")
    op.drop_constraint("uq_department_directory_key", "departments")
    op.drop_column("departments", "directory_key")
    op.drop_column("departments", "directory_scope")
    op.drop_column("memberships", "directory_scope")
