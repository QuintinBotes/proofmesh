"""The warehouse's own copy of invoices, and a memo on it."""
import sqlalchemy as sa
from alembic import op

revision: str = "7e1a"
down_revision = None


def upgrade():
    op.create_table("invoices", sa.Column("ref", sa.String(length=16), nullable=False))
    op.add_column("invoices", sa.Column("memo", sa.Text(), nullable=True))
