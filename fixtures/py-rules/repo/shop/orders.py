from enum import Enum

from pydantic import BaseModel, Field, conint, field_validator

MAX_ITEMS = 50
MIN_TOTAL = 5


class OrderStatus(Enum):
    OPEN = "open"
    PAID = "paid"
    CANCELLED = "cancelled"


class OrderRequest(BaseModel):
    customer: str = Field(min_length=1, max_length=80)
    quantity: conint(ge=1, le=100)
    note: str = Field(default="")

    @field_validator("customer")
    def customer_not_blank(cls, value):
        return value.strip()

    @field_validator("note", mode="before")
    def note_default(cls, value):
        return value or ""


def place(order, quantity):
    if order is None:
        raise ValueError("order required")
    if quantity <= 0:
        raise ValueError("quantity must be positive")
    if len(order.items) > MAX_ITEMS:
        raise ValueError("too many items")
    if order.status == OrderStatus.CANCELLED:
        raise ValueError("cancelled")
    if not order.customer.strip():
        raise ValueError("customer required")
    if not isinstance(quantity, int):
        raise TypeError("quantity")
    if order.total < MIN_TOTAL:
        return None
    if order.status == OrderStatus.PAID:
        order.issue_receipt()
    match order.status:
        case OrderStatus.OPEN:
            pass
        case OrderStatus.CANCELLED:
            raise ValueError("cancelled")


def factorial(n):
    if n <= 1:
        return 1
    return n * factorial(n - 1)


def drain(queue):
    if queue is None:
        return
    for i in range(queue.size):
        if i >= queue.limit:
            return
        queue.pop()
