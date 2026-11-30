-- Proofmesh catalog, migration 0029: OSV advisory files a person imported for a repository (#246, FR2160 to FR2166). Proofmesh reads them,
-- downloads nothing and holds no vulnerability database. lockfiles holds the package versions read at import; files the hash of each manifest
-- and lockfile then, so a later edit marks the import stale.
CREATE TABLE advisory_import (
  repository_id TEXT NOT NULL REFERENCES repository(id),
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  advisories TEXT NOT NULL CHECK (json_valid(advisories)),
  lockfiles TEXT NOT NULL CHECK (json_valid(lockfiles)),
  files TEXT NOT NULL CHECK (json_valid(files)),
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, name)
) STRICT;
