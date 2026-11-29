"""Optional OIDC connection, per-browser challenges and external identity bindings."""

import sqlalchemy as sa
from alembic import op

revision = "139_enterprise_login"
down_revision = "138d_local_accounts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("installation", sa.Column("enterprise_connection", sa.Text()))
    op.add_column("web_sessions", sa.Column("enterprise_flow", sa.Text()))
    op.create_table(
        "enterprise_identities",
        sa.Column("issuer", sa.String(500), primary_key=True),
        sa.Column("subject", sa.String(255), primary_key=True),
        sa.Column(
            "local_subject",
            sa.String(255),
            sa.ForeignKey("local_accounts.subject"),
            nullable=False,
            unique=True,
        ),
    )


def downgrade() -> None:
    op.drop_table("enterprise_identities")
    op.drop_column("web_sessions", "enterprise_flow")
    op.drop_column("installation", "enterprise_connection")
