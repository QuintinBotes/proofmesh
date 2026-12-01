-- Proofmesh catalog, migration 0035: query plans and index usage (#615, FR5500 to FR5509).
-- A plan row is what an auto_explain log showed for one statement fingerprint (#583) on one table in one source, window and server:
-- how many plans scanned the table sequentially (or through which index), the rows a filter removed, the statement duration and the
-- columns the filter named. The filter text itself is never stored, so no literal is. An index-usage row is a pg_stat_user_indexes or
-- pg_stat_user_tables row, or a MySQL sys.schema_unused_indexes entry; index_name '' is the table's own counters.
CREATE TABLE observation_plan (
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL, window_from TEXT NOT NULL, window_to TEXT NOT NULL, server TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL, statement TEXT NOT NULL, table_name TEXT NOT NULL,
  node TEXT NOT NULL CHECK (node IN ('seq_scan', 'index_scan')), index_name TEXT NOT NULL DEFAULT '',
  filter_columns TEXT NOT NULL, plans INTEGER NOT NULL CHECK (plans >= 1), rows_removed INTEGER NOT NULL CHECK (rows_removed >= 0), duration_ms REAL NOT NULL CHECK (duration_ms >= 0),
  imported_by TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, source, window_from, window_to, server, fingerprint, table_name, node, index_name)
) STRICT, WITHOUT ROWID;

CREATE TABLE observation_index_usage (
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL, window_from TEXT NOT NULL, window_to TEXT NOT NULL, server TEXT NOT NULL DEFAULT '',
  table_name TEXT NOT NULL, index_name TEXT NOT NULL DEFAULT '',
  scans INTEGER NOT NULL CHECK (scans >= 0), tuples_read INTEGER, tuples_fetched INTEGER, seq_scans INTEGER, seq_tuples_read INTEGER, live_tuples INTEGER,
  imported_by TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, source, window_from, window_to, server, table_name, index_name)
) STRICT, WITHOUT ROWID;
