-- Proofmesh catalog, migration 0034: resilience metrics and the trace sampling rate (#593, FR4600 to FR4609).
-- A call import may record the rate the traces were sampled at. Breaker and retry metric exports become one row per component
-- (a Resilience4j breaker or retry, a Polly or Microsoft.Extensions.Resilience pipeline) per source and window: the calls through it
-- and how often it fired (not-permitted calls or an opening for a breaker, calls that needed a retry for a retry), with the service
-- label the export carried and the service the identity map (#590) maps it to.
ALTER TABLE observation_call ADD COLUMN sample_rate REAL CHECK (sample_rate IS NULL OR (sample_rate > 0 AND sample_rate <= 1));

CREATE TABLE observation_resilience (
  repository_id TEXT NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  source TEXT NOT NULL, window_from TEXT NOT NULL, window_to TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('breaker', 'retry')),
  component TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', service TEXT,
  calls INTEGER NOT NULL CHECK (calls >= 0), fired INTEGER NOT NULL CHECK (fired >= 0), opened INTEGER NOT NULL CHECK (opened IN (0, 1)),
  imported_by TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, source, window_from, window_to, kind, component, label)
) STRICT, WITHOUT ROWID;
