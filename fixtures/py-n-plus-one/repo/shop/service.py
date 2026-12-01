from sqlalchemy import select

from .models import Order


# A query per customer, inside a for loop: N+1.
def totals_by_customer(session, customer_ids):
    totals = []
    for customer_id in customer_ids:
        rows = session.query(Order).filter(Order.customer_id == customer_id).limit(100).all()
        totals.append(len(rows))
    return totals


# A get per id, inside a comprehension: N+1.
def totals_of(session, ids):
    return [session.get(Order, i) for i in ids]


# Every row of the table, no limit: unbounded.
def listing(session):
    return session.scalars(select(Order)).all()


# The same query with a limit is bounded, and a query outside a loop is not N+1.
def page(session):
    return session.query(Order).limit(20).all()


# The query in a for header runs once; only the body repeats.
def ids_then_one(session):
    for order in session.query(Order).limit(5).all():
        print(order.id)


# A loop and an unbounded query, but nothing an endpoint calls reaches it.
def nightly_audit(session, customer_ids):
    n = 0
    for customer_id in customer_ids:
        n += len(session.query(Order).filter(Order.customer_id == customer_id).all())
    return n
