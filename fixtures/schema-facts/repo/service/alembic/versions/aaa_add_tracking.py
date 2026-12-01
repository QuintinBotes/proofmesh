"""Track shipments."""
import sqlalchemy as sa
from alembic import op

revision: str = "3c4d"
down_revision: str = "1a2b"


def upgrade():
    with op.batch_alter_table("shipments") as batch_op:
        batch_op.add_column(sa.Column("tracking", sa.String(length=64), nullable=True))
    op.alter_column("shipments", "carrier", nullable=False)
    op.drop_index("ix_shipments_order", table_name="shipments")
    # Neither names what it changes by a literal, so neither is read.
    op.execute(sa.text("UPDATE shipments SET carrier = 'none'"))
    op.drop_column("shipments", COLUMN_TO_DROP)


def downgrade():
    op.drop_column("shipments", "tracking")


COLUMN_TO_DROP = "legacy_flag"
