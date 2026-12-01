-- Proofmesh catalog, migration 0032: deployment events a person imported (#592, FR4300 to FR4309).
-- One row per deployment of a service to an environment: the commit and when it went live. Proofmesh reads a file; nothing is fetched.
-- The service is its declared id (.proofmesh/services.yaml) and repository_id the repository that declares it, so a deploy joins the facts of that repository.
CREATE TABLE deployment_event (
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL, service TEXT NOT NULL, env TEXT NOT NULL,
  commit_sha TEXT NOT NULL CHECK (commit_sha NOT GLOB '*[^0-9a-f]*' AND length(commit_sha) BETWEEN 7 AND 64),
  deployed_at TEXT NOT NULL,
  imported_by TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, source, service, env, deployed_at, commit_sha)
) STRICT, WITHOUT ROWID;
CREATE INDEX deployment_event_by_service ON deployment_event (repository_id, service, env, deployed_at);
