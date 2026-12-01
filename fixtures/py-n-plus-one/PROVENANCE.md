# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code. Neither `sqlalchemy` nor `fastapi` is installed: entities are matched by the names the code gives them and the routes by the imports.

`repo/shop/service.py` holds the cases for SQLAlchemy (#668): `totals_by_customer` (a `query` in a `for` body, bounded by `limit`) and `totals_of` (a `get` in a comprehension's element) are N+1, `listing` is `scalars(select(...)).all()` with no `limit` (unbounded), `page` is bounded by `limit`, `ids_then_one` queries in a `for` header (runs once, not N+1), and `nightly_audit` has both patterns but no endpoint reaches it. The expectations in `packages/proofmesh/test/n-plus-one-orms.test.ts` are written by hand.
