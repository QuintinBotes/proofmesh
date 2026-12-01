"""Track shipments."""
import sqlalchemy as sa
from alembic import op

revision = "0002"
down_revision = "0001"


def upgrade():
    op.add_column("shipment", sa.Column("carrier", sa.String(length=20), nullable=False, server_default="none"))
    op.add_column("shipment", sa.Column("tracking", sa.String(length=40), nullable=False))
    op.create_index("ix_shipment_carrier", "shipment", ["carrier"], postgresql_concurrently=True)
    op.create_index("ix_shipment_tracking", "shipment", ["tracking"])
    op.execute("UPDATE shipment SET tracking = 'n/a'")


def downgrade():
    op.drop_column("shipment", "tracking")
