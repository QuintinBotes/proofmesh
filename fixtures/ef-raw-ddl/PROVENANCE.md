# Provenance

Project-authored for Proofmesh. Apache-2.0. No third-party code, and no EF Core package is installed: `Migration` and `MigrationBuilder` are names the files use and never define. A synthetic repository for raw DDL in EF Core migrations (#659); the expectations in `packages/proofmesh/test/ef-raw-ddl.test.ts` are written by hand from these files.

- `repo/src/Ledger/Migrations/20240101000000_CreateEntries.cs` creates `Entries` with the builder, and then `Sql`s a plain index on it, and (a verbatim string of two statements) a table `Archive` and a view.
- `repo/src/Ledger/Migrations/20240201000000_TuneEntries.cs` alters `Entries` with the builder and with `Sql`: a regular string with an escape (a column NOT NULL with no default, then a backfill `UPDATE`), a raw string literal, literals joined by `+`, and a `Sql` whose string is a variable, an interpolation and a constant, which are not read; its `Down` calls `Sql` too, which is not read.
- `repo/src/Ledger/Migrations/20240301000000_DropArchive.cs` drops the `Archive` table that only raw SQL created.
