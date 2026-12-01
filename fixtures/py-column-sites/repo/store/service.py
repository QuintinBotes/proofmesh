from sqlalchemy import insert, select, text, update

from .models import Order, RushOrder


def kinds(session):
    return session.query(Order.kind).filter(Order.id > 1).all()


def whole(session):
    rows = session.scalars(select(Order)).all()
    return [r.id for r in rows]


def one(session, oid):
    return session.get(Order, oid)


def place(session):
    session.add(Order(kind="x", note="n"))
    session.commit()


def rush(session):
    session.add(RushOrder(kind="rush"))
    session.commit()


def build():
    return Order(kind="unsaved")


def rename(session, oid):
    order = session.get(Order, oid)
    order.note = "changed"
    session.commit()


def bump(session):
    session.execute(update(Order).where(Order.id == 1).values(kind="y"))
    session.query(Order).filter(Order.kind == "x").update({"note": "z"})
    session.execute(insert(Order).values(kind="w"))


def raw(session, kind):
    return session.execute(text("select id, memo from orders where kind = :kind"), {"kind": kind})


def dynamic(session, table):
    return session.execute(text(f"select * from {table}"))


def concat(session, table):
    return session.execute(text("select * from " + table))


def variable(session, sql):
    return session.execute(text(sql))


def maintenance(session):
    return session.execute(text("vacuum analyze"))
