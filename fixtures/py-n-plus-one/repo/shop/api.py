from fastapi import APIRouter

from .service import listing, page, totals_by_customer, totals_of

router = APIRouter(prefix="/orders")


@router.get("/")
def all_orders():
    return listing(None)


@router.get("/page")
def first_page():
    return page(None)


@router.get("/totals")
def totals():
    return totals_by_customer(None, [1, 2, 3])


@router.get("/totals-of")
def totals_of_ids():
    return totals_of(None, [1, 2, 3])
