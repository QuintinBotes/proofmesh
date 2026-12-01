from sqlalchemy import func, select
from sqlalchemy.orm import defer, load_only

from .models import Order, RushOrder


def narrow(session):
    return session.query(Order).options(load_only(Order.kind)).all()


def deferred(session):
    return session.scalars(select(Order).options(defer(Order.note))).all()


def counted(session):
    return session.execute(select(func.count(Order.id)).where(Order.kind == "x")).scalar()


def pair(session):
    return session.execute(select(Order.kind, RushOrder.id).order_by(Order.note)).all()
