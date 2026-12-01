-- Proofmesh catalog, migration 0031: what a query import carries beyond the statement (#608, FR2205 to FR2209).
-- A row gains the OpenTelemetry summary and stored procedure, the sqlcommenter tags that name code, and whether its text was cut off.
-- A source and window gains the servers it came from (statistics are per server, replicas differ) and what the statistics source dropped:
-- pg_stat_statements evictions (dealloc) and MySQL calls counted under no digest, queries that ran and are in no row.
ALTER TABLE observation_query ADD COLUMN summary TEXT;
ALTER TABLE observation_query ADD COLUMN procedure TEXT;
ALTER TABLE observation_query ADD COLUMN tags TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(tags));
ALTER TABLE observation_query ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1));

CREATE TABLE observation_query_window (
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL, window_from TEXT NOT NULL, window_to TEXT NOT NULL,
  servers TEXT NOT NULL CHECK (json_valid(servers)),
  dealloc INTEGER CHECK (dealloc IS NULL OR dealloc >= 0),
  overflow_calls INTEGER CHECK (overflow_calls IS NULL OR overflow_calls >= 0), overflow_total_ms REAL,
  PRIMARY KEY (repository_id, source, window_from, window_to)
) STRICT, WITHOUT ROWID;
