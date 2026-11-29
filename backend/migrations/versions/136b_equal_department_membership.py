"""Remove the primary designation while retaining every department membership."""

import sqlalchemy as sa
from alembic import op

revision = "136b_equal_department_membership"
down_revision = "135a_application_capabilities"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_index("uq_department_members_primary", table_name="department_members")
    op.drop_column("department_members", "is_primary")


def downgrade() -> None:
    op.add_column(
        "department_members",
        sa.Column("is_primary", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.execute("""
        UPDATE department_members AS target SET is_primary = true
        FROM (
            SELECT DISTINCT ON (member_id) member_id, department_id
            FROM department_members ORDER BY member_id, department_id
        ) AS chosen
        WHERE target.member_id = chosen.member_id AND target.department_id = chosen.department_id
    """)
    op.alter_column("department_members", "is_primary", server_default=None)
    op.create_index(
        "uq_department_members_primary",
        "department_members",
        ["member_id"],
        unique=True,
        postgresql_where=sa.text("is_primary"),
    )
