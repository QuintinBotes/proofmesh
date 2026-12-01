from .models import Order


class Orders:
    def __init__(self, db):
        self.db = db

    def kinds(self):
        return self.db.query(Order.kind).order_by(Order.id).all()
