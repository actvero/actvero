"""Join the member application and system integration permission histories."""

revision = "143_merge_integration_writes"
down_revision = ("142_member_applications", "137c_integration_read_write")
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
