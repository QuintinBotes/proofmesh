-- Architecture rules are query-time repository policy, independent of adapter settings and snapshot identity.
CREATE TABLE boundary_policy (
  repository_id TEXT PRIMARY KEY REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  document TEXT NOT NULL
) STRICT;
