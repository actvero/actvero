"""Register member-authenticated backends and bind existing resources."""

import sqlalchemy as sa
from alembic import op

revision = "142_member_applications"
down_revision = "141_directory_enrollment"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "member_applications",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), sa.ForeignKey("tenants.id"), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("origin", sa.String(500), nullable=False),
        sa.Column("secret_hash", sa.String(64), unique=True, nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.UniqueConstraint("tenant_id", "name"),
    )
    op.create_index("ix_member_applications_tenant_id", "member_applications", ["tenant_id"])
    for table in ("workbenches", "mcp_services"):
        op.add_column(
            table,
            sa.Column("member_application_id", sa.Uuid(), sa.ForeignKey("member_applications.id")),
        )
        op.create_index(f"ix_{table}_member_application_id", table, ["member_application_id"])


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM member_applications)")):
        raise RuntimeError("已登记成员应用，请使用升级前的备份回退")
    for table in ("workbenches", "mcp_services"):
        op.drop_column(table, "member_application_id")
    op.drop_table("member_applications")
