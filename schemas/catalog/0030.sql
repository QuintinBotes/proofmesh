-- Proofmesh catalog, migration 0030: database query observations a person imported from an OTLP trace, a pg_stat_statements export or a slow-query log
-- (#583, FR2190 to FR2196). A row is one fingerprinted statement seen at one code site (site_key '' when none was named) in one source and window.
-- site holds the resolved symbol with its file hash then, so a later edit marks the row stale as for observation_call.
CREATE TABLE observation_query (
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL, format TEXT NOT NULL, window_from TEXT NOT NULL, window_to TEXT NOT NULL,
  fingerprint TEXT NOT NULL, site_key TEXT NOT NULL,
  statement TEXT NOT NULL, op TEXT NOT NULL,
  tables TEXT NOT NULL CHECK (json_valid(tables)), columns TEXT NOT NULL CHECK (json_valid(columns)), selected TEXT CHECK (selected IS NULL OR json_valid(selected)),
  calls INTEGER NOT NULL CHECK (calls BETWEEN 1 AND 9007199254740991),
  total_ms REAL NOT NULL, mean_ms REAL NOT NULL, min_ms REAL, max_ms REAL NOT NULL, p50_ms REAL, p95_ms REAL, p99_ms REAL,
  site TEXT CHECK (site IS NULL OR json_valid(site)), site_evidence TEXT,
  imported_by TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, source, window_from, window_to, fingerprint, site_key)
) STRICT, WITHOUT ROWID;
