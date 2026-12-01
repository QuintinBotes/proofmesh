import httpx
from django.db import transaction


def charge(oid):
    return httpx.post("/api/payments/charge", json={"order": oid})


def place(session, oid):
    # A transaction block: the payment call is inside; the receipt after it is not.
    with session.begin():
        session.add(oid)
        charge(oid)
    httpx.post("/api/mail/receipt", json={"order": oid})


def ship(session, oid):
    # A begin with its commit: the call between them is inside.
    session.begin()
    httpx.post("/api/shipping/ship", json={"order": oid})
    session.commit()
    httpx.post("/api/mail/shipped", json={"order": oid})


@transaction.atomic
def refund(oid):
    httpx.post("/api/payments/refund", json={"order": oid})


def notify(oid):
    httpx.post("/api/mail/notify", json={"order": oid})
