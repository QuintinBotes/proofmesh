-- Proofmesh link file format 0.4. Superset of 0.3: the shared_table, shared_table_member and shared_table_site tables of the shared_table rule, the tables two or more members reach, with their reader and writer sites per member (#610). Format 0.3 was a superset of 0.2: the calls, inherits, implements and references link types of the package_symbol rule (#28).
-- Earlier: format 0.3 added the calls, inherits, implements and references link types of the package_symbol rule, from a site in one member that reaches a package to the symbol of the member that builds that package (#28). Format 0.2 was a superset of 0.1: the deploys and uses_resource link types, from cloud resources to the services that deploy to or use them (A35).
-- Cross-repository links (A7, A28) between the member snapshots of a workspace (A29).
-- Sealed like a snapshot and opened read-only; identity is the member snapshot ids and the link rules' versions.
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
-- meta keys: format_version, link_file_id, workspace, identity (canonical JSON of {members, rules}), rules (JSON {rule: version}), sealed_at
CREATE TABLE member (
  repository_id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL,
  name TEXT NOT NULL
) STRICT;
-- One link extends one fact of a member snapshot (its source assertion) across a repository boundary.
CREATE TABLE link (
  id TEXT PRIMARY KEY,
  -- calls_endpoint: an outbound HTTP client fact to an endpoint another member exposes
  -- messages: a channel a member publishes to, to the same channel another member consumes
  -- depends_on_package: a package reference to the member project that builds that package
  -- calls_service: a named downstream service to the member repository that is that service (target_symbol_id is NULL)
  -- deploys: a hosting resource to the member repository its name or container image names (target_symbol_id is NULL)
  -- uses_resource: a channel a member publishes or consumes to the messaging resource another member declares with that name
  -- calls, inherits, implements, references: a site whose target is a symbol of an installed package, to that symbol in the member that
  -- builds the package (rule package_symbol); detail holds the package, the version the source member installed and the version built
  type TEXT NOT NULL CHECK (type IN ('calls_endpoint','messages','depends_on_package','calls_service','deploys','uses_resource','calls','inherits','implements','references')),
  rule TEXT NOT NULL,
  source_repository_id TEXT NOT NULL REFERENCES member(repository_id),
  source_symbol_id TEXT NOT NULL,
  source_assertion_id TEXT NOT NULL,
  target_repository_id TEXT REFERENCES member(repository_id),
  target_symbol_id TEXT,
  confidence REAL NOT NULL CHECK (confidence > 0 AND confidence <= 1),
  resolution TEXT NOT NULL CHECK (resolution IN ('resolved','candidate','unresolved')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('no_match','ambiguous','outside_workspace')),
  detail TEXT CHECK (detail IS NULL OR json_valid(detail)),
  CHECK ((resolution = 'resolved') = (target_repository_id IS NOT NULL))
) STRICT;
CREATE TABLE link_candidate (
  link_id TEXT NOT NULL REFERENCES link(id),
  target_repository_id TEXT NOT NULL REFERENCES member(repository_id),
  target_symbol_id TEXT,
  confidence REAL NOT NULL CHECK (confidence > 0 AND confidence <= 1),
  PRIMARY KEY (link_id, target_repository_id, target_symbol_id)
) STRICT;
CREATE INDEX link_source ON link(source_repository_id, source_symbol_id);
CREATE INDEX link_target ON link(target_repository_id, target_symbol_id);
-- Shared tables (#610): a table reached from two or more members, computed when the link file is sealed. A table is its name, keyed as
-- get_table_reach keys it: its qualified name lower-cased.
CREATE TABLE shared_table (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- observed: every member spells it the same schema-qualified way and maps it explicitly. inferred: identity rests on a bare name, another
  -- spelling or a naming convention (identity says which). Neither proves the members share one database.
  basis TEXT NOT NULL CHECK (basis IN ('observed','inferred')),
  identity TEXT NOT NULL CHECK (identity IN ('schema_qualified_name','bare_name','case_insensitive_name','convention_name'))
) STRICT;
-- How one member holds the table: its first declaration, and the services the service identity map (#590) names for that code.
CREATE TABLE shared_table_member (
  key TEXT NOT NULL REFERENCES shared_table(key),
  repository_id TEXT NOT NULL REFERENCES member(repository_id),
  qualified_name TEXT NOT NULL,
  symbol_id TEXT NOT NULL,
  path TEXT NOT NULL,
  services TEXT NOT NULL CHECK (json_valid(services)),
  PRIMARY KEY (key, repository_id)
) STRICT;
-- One code symbol of a member that reaches the table. reader and writer are read from the operation the access names (a Prisma Client
-- findMany, create); unclassified is an access whose operation the snapshot does not record (a DbSet property read); migration is a file whose changes alter the table (#659, rule version 2), its operations in order.
CREATE TABLE shared_table_site (
  key TEXT NOT NULL REFERENCES shared_table(key),
  repository_id TEXT NOT NULL REFERENCES member(repository_id),
  source_symbol_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  operation TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('reader','writer','unclassified','migration')),
  basis TEXT NOT NULL CHECK (basis IN ('observed','inferred')),
  service TEXT,
  PRIMARY KEY (key, repository_id, source_symbol_id, role, operation)
) STRICT;
