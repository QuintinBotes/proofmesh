-- Proofmesh catalog, migration 0032: sequential repeats of one query under one parent span (#613, FR4100 to FR4109).
-- A query row gains how many runs of five or more such spans it had and the longest run, the observed side of an N+1 finding.
ALTER TABLE observation_query ADD COLUMN repeat_runs INTEGER NOT NULL DEFAULT 0 CHECK (repeat_runs >= 0);
ALTER TABLE observation_query ADD COLUMN repeat_max INTEGER NOT NULL DEFAULT 0 CHECK (repeat_max >= 0);
