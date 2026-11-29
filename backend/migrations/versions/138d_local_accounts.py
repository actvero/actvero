"""Add independent local password credentials, preserving existing identities."""

import sqlalchemy as sa
from alembic import op

revision = "138d_local_accounts"
down_revision = "137c_quota_policy_scope"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("member_creations", sa.Column("username", sa.String(100)))
    op.alter_column("member_creations", "email", nullable=True)
    op.create_unique_constraint(
        "uq_member_creation_username", "member_creations", ["tenant_id", "username"]
    )
    op.create_table(
        "local_accounts",
        sa.Column("subject", sa.String(255), primary_key=True),
        sa.Column("username", sa.String(320), nullable=False, unique=True),
        sa.Column("email", sa.String(320), unique=True),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("password_hash", sa.String()),
        sa.Column("marker", sa.String(64), unique=True),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("temporary", sa.Boolean(), nullable=False),
        sa.Column("email_verified", sa.Boolean(), nullable=False),
        sa.Column(
            "credentials_since",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.Column("mail_nonce", sa.String(64)),
    )


def downgrade() -> None:
    # A downgrade requires removing username-only operations first.
    op.alter_column("member_creations", "email", nullable=False)
    op.drop_constraint("uq_member_creation_username", "member_creations")
    op.drop_column("member_creations", "username")
    op.drop_table("local_accounts")
