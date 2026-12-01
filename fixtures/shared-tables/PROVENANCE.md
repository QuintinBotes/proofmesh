# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code. Three repositories that share tables (#610), for the shared-table report of a linked workspace: `orders-api` and `reports` are TypeScript services with Prisma schemas and Prisma Client calls, `warehouse` holds only SQL table declarations. `sales.orders` is spelled the same, schema included, and mapped explicitly in all three; `customer` is the Prisma model `Customer` (a naming convention) in two and `customer` in SQL in the third; `invoices` is mapped explicitly to a bare name in `orders-api` and declared in SQL in `warehouse`. `audit.events` and `sales.shipments` are each reached from one repository only. The expected rows in `expected.json` are written by hand from these files.

`warehouse/db/migration/V2__order_note.sql` (#659) is a Flyway migration that adds a column and an index to `sales.orders`, so the warehouse has a migration site of the shared table beside its declaration in `db/schema.sql`.

`warehouse/service/alembic/versions/7e1a_invoice_memo.py` (#659) is an Alembic revision that creates the warehouse's own `invoices` and adds a column to it: its changes are edges to the table symbol it declares, and the revision is a migration site of the shared table `invoices`.
