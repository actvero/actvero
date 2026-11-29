"""Schedule per-organization directory reconciliation and identify its audit actor."""

import sqlalchemy as sa
from alembic import op

revision = "141_directory_enrollment"
down_revision = "140_casdoor_directory"
branch_labels = None
depends_on = None

original = "(actor_id IS NULL) <> (application_id IS NULL)"


def upgrade() -> None:
    op.add_column("tenants", sa.Column("directory_sync_due", sa.DateTime(timezone=True)))
    op.drop_constraint("ck_audit_actor", "audit_events", type_="check")
    op.create_check_constraint(
        "ck_audit_actor",
        "audit_events",
        f"({original}) OR (action = 'directory.sync.auto' "
        "AND actor_id IS NULL AND application_id IS NULL)",
    )


def downgrade() -> None:
    op.drop_constraint("ck_audit_actor", "audit_events", type_="check")
    # Keep historical system events while enforcing the previous rule for new writes.
    op.create_check_constraint(
        "ck_audit_actor", "audit_events", original, postgresql_not_valid=True
    )
    op.drop_column("tenants", "directory_sync_due")
