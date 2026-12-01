# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code: a small ordering system whose schema is declared four ways, so one table is reached by DDL, Flyway, Alembic and EF Core migrations.

- `repo/db/schema.sql` is plain DDL for a reporting schema: a table with a composite key, an index, a view, a procedure and a trigger.
- `repo/db/migration/` is a Flyway directory. `V10__` sorts after `V2__` only by number, `V3__` adds a trigger, and `R__` is a repeatable view.
- `repo/db/legacy.sql` and `repo/db/mssql.sql` keep to MySQL and T-SQL habits: backtick and bracket names, table keys, `CHANGE`, `GO`, a trigger body with `;` and a `DROP` of two tables.
- `repo/db/migration/V4__invoice_memo.sql` alters `Invoices`, the table the EF migrations create and `Invoice` maps to, so one table has changes from two tools.
- `repo/service/alembic/versions/` holds two Alembic revisions whose file names sort in the opposite order to their chain (`1a2b` first, then `3c4d` named `aaa_...`).
- `repo/src/Billing/` is an EF Core context with two entities and two migrations. It declares no EF package, so the migrations are read from syntax. `Invoice.Notes` has no column, and `DueDate` and `Memo` have no property, which the comparison lists. `Warehouse` is mapped and has no migration.

`expected.json` was checked line by line against these files by hand; Proofmesh does not write it.
