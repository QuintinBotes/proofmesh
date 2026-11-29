CREATE TABLE observation_call (
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL, window_from TEXT NOT NULL, window_to TEXT NOT NULL,
  from_repo TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE, from_key TEXT NOT NULL,
  to_repo TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE, to_key TEXT NOT NULL,
  caller TEXT NOT NULL, callee TEXT NOT NULL, site TEXT NOT NULL, count INTEGER NOT NULL CHECK(count BETWEEN 1 AND 9007199254740991),
  imported_by TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY(repository_id, source, window_from, window_to, from_repo, from_key, to_repo, to_key, site)
) STRICT, WITHOUT ROWID;
CREATE INDEX observation_call_caller ON observation_call(from_repo, from_key);
CREATE INDEX observation_call_callee ON observation_call(to_repo, to_key);
