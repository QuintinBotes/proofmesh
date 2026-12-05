-- Proofmesh snapshot format 0.23 keeps the 0.22 tables and adds a content Bloom filter per file for search_sources (#1165); 0.22 added the indexes a patch reads by: evidence by file and by producer, citations by evidence, assertions by producer and by the overload evidence they name, so an edit is patched without reading every row of those tables (#625).
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE file (
  id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, content_hash TEXT, size INTEGER NOT NULL,
  language TEXT,
  disposition TEXT NOT NULL CHECK (disposition IN ('indexed','excluded_by_rule','unsupported','failed','pending')),
  disposition_detail TEXT,
  capabilities TEXT NOT NULL CHECK (json_valid(capabilities)),
  CHECK ((disposition = 'indexed') = (content_hash IS NOT NULL))
) STRICT;
CREATE TABLE evidence (
  id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES file(id), object_hash TEXT NOT NULL,
  start_byte INTEGER NOT NULL, end_byte INTEGER NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('declaration','call_site','import_statement','reference_site','configuration')),
  extractor TEXT NOT NULL, extractor_version TEXT NOT NULL,
  analysis_mode TEXT NOT NULL CHECK (analysis_mode IN ('no_execution','trusted_build')),
  CHECK (start_byte >= 0 AND end_byte > start_byte AND end_line >= start_line)
) STRICT;
CREATE TABLE symbol (
  id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES file(id),
  kind TEXT NOT NULL CHECK (kind IN ('function','class','method','interface','type_alias','variable','module','struct','enum','property','field','constructor','namespace','project','package','endpoint','table','message','channel','job','feature_flag','config_key','team','service','resource','output','module_call','env_var','image','workload')),
  name TEXT NOT NULL, qualified_name TEXT NOT NULL,
  start_byte INTEGER NOT NULL, end_byte INTEGER NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  signature TEXT, stable_key TEXT NOT NULL, evidence_id TEXT NOT NULL REFERENCES evidence(id), body_hash TEXT, body_tokens INTEGER,
  lines INTEGER, statements INTEGER, cyclomatic INTEGER, max_nesting INTEGER, params INTEGER,
  roles TEXT CHECK (roles IS NULL OR json_valid(roles)),
  detail TEXT CHECK (detail IS NULL OR json_valid(detail))
) STRICT;
CREATE TABLE external_symbol (id TEXT PRIMARY KEY, module TEXT NOT NULL, name TEXT NOT NULL, declarations TEXT CHECK (declarations IS NULL OR json_valid(declarations))) STRICT;
CREATE TABLE assertion (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('calls','imports','contains','inherits','implements','overrides','references','injects','registered_as','exposes','maps_to','runs','dispatches_to','handles','publishes','consumes','sends_to','listens_on','evaluates_flag','reads_config','depends_on','depends_on_package','owned_by','calls_service','renders','uses_hook','provides_context','uses_context','mentions','reads_env','defines_env','defines_config','builds_from')),
  origin TEXT NOT NULL CHECK (origin IN ('syntax','semantic_resolver','configuration_adapter','framework_adapter','contract_match','runtime_observation','documentation','human_assertion','model_hypothesis')),
  resolution TEXT NOT NULL CHECK (resolution IN ('resolved','resolved_external','candidate','ambiguous','unresolved')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('symbol','file')), source_id TEXT NOT NULL,
  target_kind TEXT CHECK (target_kind IN ('symbol','file','external')), target_id TEXT,
  reason TEXT, detail TEXT CHECK (detail IS NULL OR json_valid(detail)), adapter TEXT NOT NULL, adapter_version TEXT NOT NULL,
  analysis_mode TEXT NOT NULL CHECK (analysis_mode IN ('no_execution','trusted_build')),
  site_path TEXT NOT NULL DEFAULT '', site_byte INTEGER NOT NULL DEFAULT 0,
  CHECK ((resolution IN ('resolved','resolved_external')) = (target_id IS NOT NULL)),
  CHECK ((resolution = 'resolved_external') = (target_kind IS 'external')),
  CHECK ((resolution IN ('resolved','resolved_external')) OR reason IS NOT NULL)
) STRICT;
CREATE TABLE assertion_evidence (
  assertion_id TEXT NOT NULL REFERENCES assertion(id), evidence_id TEXT NOT NULL REFERENCES evidence(id),
  PRIMARY KEY (assertion_id, evidence_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE assertion_candidate (
  assertion_id TEXT NOT NULL REFERENCES assertion(id), symbol_id TEXT NOT NULL REFERENCES symbol(id),
  rank INTEGER NOT NULL, reason TEXT NOT NULL, type TEXT NOT NULL DEFAULT '', site_path TEXT NOT NULL DEFAULT '', site_byte INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (assertion_id, symbol_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE edge (
  src TEXT NOT NULL, type TEXT NOT NULL, dst TEXT NOT NULL, resolution TEXT NOT NULL,
  assertion_id TEXT NOT NULL REFERENCES assertion(id),
  PRIMARY KEY (src, type, dst, assertion_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX edge_by_dst ON edge (dst, type, src);
CREATE INDEX assertion_by_source ON assertion (source_id, type);
CREATE INDEX assertion_by_resolution ON assertion (resolution, type, id);
CREATE INDEX assertion_by_target ON assertion (target_id, type);
CREATE INDEX candidate_by_symbol ON assertion_candidate (symbol_id);
CREATE INDEX candidate_by_site ON assertion_candidate (symbol_id, site_path, site_byte, type, assertion_id);
CREATE INDEX assertion_by_source_site ON assertion (source_id, site_path, site_byte, type, id);
CREATE INDEX assertion_by_target_site ON assertion (target_id, site_path, site_byte, type, id);
CREATE INDEX assertion_unresolved_by_callee ON assertion (json_extract(detail, '$.callee'), site_path, site_byte, type, id) WHERE type = 'calls' AND resolution = 'unresolved';
CREATE INDEX assertion_unresolved_by_site ON assertion (site_path, site_byte, id) WHERE type = 'calls' AND resolution = 'unresolved';
CREATE INDEX symbol_deprecated ON symbol (id) WHERE roles LIKE '%"deprecated"%';
CREATE INDEX file_generated ON file (path) WHERE json_extract(capabilities, '$.generated') = 'true';
CREATE INDEX symbol_by_file ON symbol (file_id, start_line);
CREATE INDEX symbol_by_body_hash ON symbol (body_hash) WHERE body_hash IS NOT NULL;
CREATE UNIQUE INDEX symbol_by_key ON symbol (stable_key);
CREATE VIRTUAL TABLE symbol_fts USING fts5(symbol_id UNINDEXED, name, qualified_name, tokenize = 'trigram');
-- Aggregates for the overview, filled at index time: resolved relationships between files by type, and symbols per file.
CREATE TABLE file_link (src_file TEXT NOT NULL, dst_file TEXT NOT NULL, type TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (src_file, dst_file, type)) STRICT, WITHOUT ROWID;
CREATE TABLE file_stat (file_id TEXT PRIMARY KEY, symbols INTEGER NOT NULL, entries INTEGER NOT NULL) STRICT, WITHOUT ROWID;
-- Concept search (FR581): each term of an indexed file (identifier words split from camelCase, PascalCase and snake_case, a multi-word identifier whole with its words joined, and the words of comments, docstrings and string literals) with the lines it occurs on, once per occurrence, space-separated and ascending; line 0 is the file's path. term_file holds a file's count of occurrences, its length for ranking.
CREATE TABLE term (term TEXT NOT NULL, file_id TEXT NOT NULL, lines TEXT NOT NULL, PRIMARY KEY (term, file_id)) STRICT, WITHOUT ROWID;
CREATE TABLE term_file (file_id TEXT PRIMARY KEY, terms INTEGER NOT NULL) STRICT, WITHOUT ROWID;

CREATE TABLE local_binding (
  file_id TEXT NOT NULL REFERENCES file(id), declaration_byte INTEGER NOT NULL,
  evidence_id TEXT NOT NULL REFERENCES evidence(id), name TEXT NOT NULL, stable_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('parameter','variable','type_parameter')),
  PRIMARY KEY(file_id, declaration_byte)
) STRICT, WITHOUT ROWID;
CREATE TABLE local_use (
  file_id TEXT NOT NULL, line INTEGER NOT NULL, start_byte INTEGER NOT NULL, declaration_byte INTEGER NOT NULL,
  evidence_id TEXT NOT NULL REFERENCES evidence(id), PRIMARY KEY(file_id, line, start_byte),
  FOREIGN KEY(file_id, declaration_byte) REFERENCES local_binding(file_id, declaration_byte)
) STRICT, WITHOUT ROWID;

CREATE TABLE navigation_declaration (
  extractor TEXT NOT NULL, stable_key TEXT NOT NULL, evidence_id TEXT NOT NULL REFERENCES evidence(id),
  name TEXT NOT NULL, kind TEXT NOT NULL, symbol_id TEXT REFERENCES symbol(id),
  PRIMARY KEY(extractor, stable_key)
) STRICT, WITHOUT ROWID;
-- A target in a file a precise adapter could not index has no declaration and yields no answer.
CREATE TABLE navigation_use (
  file_id TEXT NOT NULL REFERENCES file(id), line INTEGER NOT NULL, start_byte INTEGER NOT NULL,
  extractor TEXT NOT NULL, stable_key TEXT NOT NULL, evidence_id TEXT NOT NULL REFERENCES evidence(id),
  PRIMARY KEY(file_id, line, start_byte, extractor, stable_key)
) STRICT, WITHOUT ROWID;
CREATE INDEX evidence_by_file ON evidence (file_id);
CREATE INDEX evidence_by_extractor ON evidence (extractor);
CREATE INDEX assertion_by_adapter ON assertion (adapter);
CREATE INDEX assertion_evidence_by_evidence ON assertion_evidence (evidence_id);
CREATE INDEX assertion_overload_declaration ON assertion (json_extract(detail, '$.overload_declaration')) WHERE detail LIKE '%overload_declaration%';
CREATE INDEX assertion_overload_use ON assertion (json_extract(detail, '$.overload_use')) WHERE detail LIKE '%overload_use%';
-- Content index of search_sources (#1165): one Bloom filter per indexed file over the trigrams of its lower-cased text, as base64 (a delta and the normalized dump are JSON), so a query reads only the files that can contain it.
CREATE TABLE content_bloom (file_id TEXT PRIMARY KEY, bloom TEXT NOT NULL) STRICT, WITHOUT ROWID;
