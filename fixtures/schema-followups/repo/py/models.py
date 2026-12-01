from sqlalchemy import Column, Integer, String
from sqlalchemy.orm import declarative_base, relationship

Base = declarative_base()


class Gizmo(Base):
    __tablename__ = "gizmos"

    id = Column(Integer, primary_key=True)
    name = Column("gizmo_name", String(50))
    colour = Column(String)
    parts = relationship("Part")

    @property
    def label(self):
        return self.name
