# Runtime observations

Proofmesh never connects to a metrics system or a running service (A30). A person exports what they observed into a JSON file in the Proofmesh observations schema and imports it with `proofmesh observe import <repository> <file>`. The counts are then shown beside static facts as what was observed in that window, never as load derived from code.

## The file

`schemas/observations/0.4.schema.json` accepts these fields. Versions 0.1 through 0.3 remain supported.

- `source`: where the numbers came from; `window`: the observed interval, RFC 3339.
- `counts`: requests per endpoint, rows read or written per table, messages per channel.
- `property_reads`: entity properties observed read while serving an endpoint. `entity` is the runtime type of the instance and `declaring_type` the declaring type when it differs (inherited or table-per-hierarchy properties). `reads` counts requests that read the property, `calls` counts getter calls. `read_kind` separates reads the ORM makes while materialising or tracking an entity (`orm`: loaded, not necessarily used) from reads by application code (`application`).

`proofmesh observe validate <file>` checks a file without importing it.

## Service identity (#590, FR3110 to FR3114)

Telemetry, workloads, clients and code join on one id per service, `service:<namespace>/<name>`, which a person declares and Proofmesh verifies. It never infers one. Each repository may check in `.proofmesh/services.yaml` (`schemas/services/0.1.schema.json`); a workspace's map is the union of its members' files, so one file can declare the services of several repositories, and a service declared twice is refused.

```yaml
schema_version: "0.1"
services:
  - id: service:shop/orders
    repository: orders          # the registered name
    path: services/orders       # a monorepo holds many services; the root when absent
    workloads: [orders-web]
    telemetry:
      - { namespace: shop, name: orders }   # OpenTelemetry service.namespace and service.name
    clients: [OrdersClient]
    aliases: [orders-service]
```

- `proofmesh workspace link` resolves a `calls_service` name or a registry entry that the map declares to that service's repository at confidence 1, with the service ids in the link's `detail`. A declared name wins over name matching, which is used only for names the map does not declare. A name two services declare is a candidate, never a pick. The map's digest joins the link file's identity, so a changed map seals a new file.
- `proofmesh services check <workspace | repository> [<otlp.json>...] [--json]` verifies the declarations (a repository that is not registered, a path that is not a directory, two services in one place, a telemetry or other name claimed twice) and maps each OTLP resource's `service.namespace` and `service.name` through the map. A name is mapped only by an exact declaration. `unknown_service` and `unknown_service:*`, names the map does not declare (including one that differs only by namespace) and names two services declare are listed for review and never merged. It exits 1 on a bad declaration or a clash.
- The map is read from the sealed snapshots, not the working tree (#638, FR4900 to FR4906). The indexer keeps `.proofmesh/services.yaml` as a captured file (role `registry`), so an answer is reproducible from its snapshot: `workspace link` reads the members' linked snapshots, `services check` and the imports the repository's current one, and an entity export the exported snapshot (an earlier one named by `--since` reads its own). An edit changes nothing until the repository is indexed again, and a repository with no snapshot has no map to read. The rule is for this file because its digest joins link file identity and its ids key exports. `clients.yaml` is already part of snapshot identity; `export.yaml` stays read when the export runs, so an edit that withholds more applies at once; `standards.yaml`, `practices.yaml` and `pii.yaml` are still read from the working tree at query time (a standards answer names the file's hash).
- `observe import-queries --format otlp-json` maps the span resources' `service.namespace` and `service.name` through the map of the repository and the members of its workspaces, as `services check` does, and lists after the summary the names it maps (with the repository that declares each, when it is another), those the map does not declare, `unknown_service` and clashes. Nothing is matched by similarity and no statement is dropped; an invalid map stops the import before anything is stored. The other query formats carry no service name. `import-deploys` maps its events through the map as above; there is no metrics import by service.
- `proofmesh export` keys a declared service by its canonical id (`service:shop/orders`), keys its declared workloads by that id in place of the repository name, and ends a resolved service link at the service id.

## Queries

- `get_table_reach` lists the reads of the entities mapped to a table beside the static reach.
- `get_property_reads` answers by endpoint or by entity, independent of table mapping: every read with its kind and callers, `loaded_not_used` (ORM reads with no application read, the candidates to leave out of a projection) and `unread_mapped_properties` (properties the snapshot declares on the entity that no import mentions).
- With an endpoint, `get_property_reads` also gives the static side: `static_reads`, the properties of mapped entities (their subtypes and base types) that code on a resolved path from the endpoint reads, with up to five readers and the hop count; `static_bound`, the calls on those paths with no single resolved target, past which reads are not seen; and `comparison`, which properties were read statically and observed, only statically, or only observed, counting application reads only. Static reads are an upper bound on one request and miss reflection and serialization: an entity returned whole is read property by property by the serializer.

A property absent from the imports was not seen read in that window. That is not evidence that nothing reads it, and every answer says so.

## Coverage reports (#241, FR2060 to FR2067)

`find_tests` and `impact_completeness` find tests by static reach through the call graph, which misses a test that runs code through reflection, dependency injection, a framework or an HTTP call, and lists tests that could reach code but never do. A coverage report a test run wrote settles it, and Proofmesh imports one beside the static facts. It runs no test; a person or CI produces the report.

`proofmesh observe import <repository> <report> --format lcov|cobertura|jacoco|go-cover [--source NAME] [--test NAME] [--strip-prefix P]`:

- Formats: LCOV (istanbul, c8, gcov and lcov for JavaScript and C/C++), Cobertura XML (coverage.py, coverlet for Python and .NET), JaCoCo XML (JVM) and the Go coverprofile (`go test -coverprofile`). Others convert to one of them. Line coverage only: a line is executed when it has a hit.
- Paths: a report path is matched to the snapshot path it equals, else, after `--strip-prefix` is stripped, to the one indexed path it ends with or that ends with it, the longest shared suffix winning. A path two indexed paths match equally (`util.ts` with `src/a/util.ts` and `src/b/util.ts`) is `ambiguous`, and one no indexed path matches `not_in_snapshot`; the command lists both and attaches neither. It prints the files matched and the lines covered.
- Each matched file is stored with its content hash in the current snapshot. Coverage of a file whose content in the asked snapshot differs is `stale`: it is shown, and sets no status, until a new report is imported.
- `--source` labels the import (default: the file name without its extension); a report of the same source replaces the earlier one. Tests: LCOV `TN:` records name the test of each record; with `--test NAME` the whole report is that test's, and it replaces only that test's lines in the source, so one report per test builds a per-test map.
- `proofmesh observe validate <report> --format F` reads a report and prints its files, lines covered and tests without importing it. `observe list` lists coverage imports beside observations.

What the answers say:

- Each executable line belongs to the innermost symbol holding it, as `get_symbols_at` picks it, or to the file's module; a file asked for by path holds every line. A symbol is executed when at least one of its lines has a hit; `lines_covered` and `lines_total` let a caller ask for more. A declaration line that runs at import, such as a Python `def`, counts for its function.
- `find_tests` and `get_symbol` (full envelope) carry `coverage: { executed, lines_covered, lines_total, source, format, window, stale, at }` when an import covers the subject's file, from the newest import of that file that is not stale; `at` is the first executed line. `window` is the report file's modification time. The lean header of `find_tests` says `executed by coverage <source>`, `not executed by coverage <source>` or `coverage stale <source>`. Every test a report names as running the subject, that is one test symbol of the snapshot and that no static chain lists, is a row with `evidence: coverage`, depth 1 and no chain; static rows are never removed.
- `impact_completeness` marks a dependent that no test reaches statically and whose lines the report shows executed `covered`, with the report's source, and counts `covered` apart in `totals` and the summary; `neither` is then neither changed, statically tested nor covered. `proofmesh completeness` treats covered as tested for its exit code unless `--static-only` is given.
- `workspace_status` lists each import with its source, format, time, window, files matched and stale files.
- Coverage adds no relationship and changes no basis (FR189). With no import, every answer is as it was.

## Recording property reads in a .NET test run

A recipe that produced valid files for an ASP.NET application with an EF6 model, in an integration-test project. It is a capture helper a person adds to their own test project; Proofmesh ships no agent and runs nothing.

1. Patch every entity getter with a Harmony postfix. Enumerate the element types of every `DbSet` on the context and every subtype of them in the model assembly: patching only the `DbSet` element types misses every subtype.
2. Label each request. A Harmony prefix on the endpoint middleware's invoke method stores `METHOD RoutePattern.RawText` in an `AsyncLocal`, which matches Proofmesh endpoint names exactly. Clear the label when the request ends, or later reads inherit it.
3. Classify each read by walking the stack of every getter call: a frame inside the ORM's namespaces is an `orm` read, anything else an `application` read, and the nearest application frame is the caller. Sampling the first few stacks per property misclassifies everything as ORM, because the ORM reads first.
4. Aggregate per endpoint, runtime type, declaring type, property and kind: requests that read it, getter calls, up to twenty callers. Write the file and run `proofmesh observe validate`.

## Runtime call traces

Export an OTLP trace to a local file, then convert and import it.

```sh
proofmesh observe convert --from otlp-json traces.json > calls.json
proofmesh observe import shop calls.json
```

Observations 0.4 accepts a `calls` array, for example `{"from":"registry.ts#dispatch","to":"handlers.ts:12","count":4,"site":"registry.ts:6"}`. Both ends accept a stable key, a file and name, or a file and line. Prefix an endpoint with `repository::` to select another member of a shared workspace. Ambiguous names appear in the import summary with candidate keys. Reimporting a source and window replaces its aggregates.

The converter pairs spans by trace and parent span ID across exported resources and scopes. It takes names from code file and function attributes, falls back to a code line or HTTP route, and reports unnamed spans and missing parents on stderr. [OpenTelemetry trace format](https://github.com/open-telemetry/opentelemetry-proto/blob/main/opentelemetry/proto/trace/v1/trace.proto)

`get_relationships` lists observed calls with their source and window. Set `include_observed` on `trace_paths`, `analyze_impact` or `find_tests` to follow them. Changed endpoint files in the selected snapshot mark calls stale. An unobserved call may still occur.

### Sampling rate (#593, FR4605)

Traces are sampled, so a site with no observed call may still run. Say what share of traces the export kept with `proofmesh observe import shop calls.json --sample-rate 0.1` (above 0 and at most 1). `find_practice` and `check_conformance` then report it as `runtime.sample_rate` beside the window and call count of every "never fires" and "unprotected hot path" claim, with the calls it implies were made. With several imports the lowest rate is shown, and one with no rate leaves it `null`: Proofmesh never assumes a rate. Below `runtime_min_calls` observed calls (default 100) the verdict is `unknown`, never `no`.

## Resilience metrics (#593, FR4600 to FR4607)

A breaker that never tripped is not a breaker that never ran, and traces cannot tell them apart. Import the metrics:

```sh
proofmesh observe import-metrics shop metrics.prom --format prometheus [--from T --to T] [--source NAME]
proofmesh observe import-metrics shop metrics.json --format otlp-metrics
```

- Read: Resilience4j `resilience4j.circuitbreaker.calls`, `.not.permitted.calls` and `.state`, and `resilience4j.retry.calls` (with `successful_with_retry` and `failed_with_retry` counted as retried); Polly and Microsoft.Extensions.Resilience `resilience.polly.strategy.events` (`OnCircuitOpened`, `OnCircuitHalfOpened`, `OnCircuitClosed`, `OnRetry`, `ExecutionRejected`) and `resilience.polly.pipeline.duration`. Prometheus names with `_total`, `_count` and `_seconds` suffixes read as their dotted OpenTelemetry names.
- The window is the data points' (OTLP start and time, Prometheus timestamps), or `--from` and `--to`, else the file's date. Counters run from the process start, which a snapshot does not say: give `--from` when you know it.
- A service label (the resource's `service.name` and `service.namespace`, or a `service_name`, `service`, `application` or `app` label) is mapped to a service only by an exact declaration in the identity map above. A component of a declared service is stored under that service's repository; an undeclared label stays with the repository you named, claimed for no service, and is listed. Nothing is matched by similarity.
- `runtime.resilience` gives `breaker_never_trips` and `retry_never_retries`: `no` when anything fired or a breaker was seen open, `yes` only with `runtime_min_calls` calls through the components and nothing fired, `unknown` otherwise. A snapshot of the state gauge shows only the state at that moment. Polly emits no metric for a strategy that never fired, so Polly metrics can show that a protection fired and never that it did not. A metric names no code site, so this does not say which site ran.

## Database query observations (#583, FR2190 to FR2196)

Import what the database actually ran, from files you provide. Nothing is fetched and nothing connects.

```sh
proofmesh observe import-queries shop traces.json --format otlp-json
proofmesh observe import-queries shop pg_stat_statements.csv --format pg-stat-statements --source prod-stats
proofmesh observe import-queries shop postgres.log --format slow-log --from 2026-01-01T00:00:00Z --to 2026-01-02T00:00:00Z
proofmesh observe import-queries shop mysql_digest.json --format mysql-digest --server mysql-primary
```

- `otlp-json` reads spans carrying `db.statement` (or `db.query.text`), with their duration as latency. The span's own `code.*` attributes name the code site, else those of the nearest named ancestor span. `pg-stat-statements` reads a JSON array, `{"rows": [...]}` or CSV with a header (`query`, `calls`, `total_exec_time` or `total_time`, optional min and max). `slow-log` reads `duration: N ms  statement: ...` lines of a Postgres log.
- Each statement is normalised (lower case, comments dropped, literals and `$n` as `?`, `IN` lists as one `?`) and fingerprinted `q_<16 hex>`, so the same query from any source is one row. Its operation, tables and columns are read from the text by pattern, not parsed: a comma join, a CTE name and a computed select item are not understood.
- A row has calls, total, mean and max latency. Spans and log entries also give min, p50, p95 and p99 (nearest rank); a `pg_stat_statements` export gives none of the percentiles, and they are null.
- The file is checked against `schemas/observations/queries.0.1.schema.json` before anything is stored. Like the call import, importing the same source and window replaces the earlier rows, and a site that is not indexed or is ambiguous is listed and left unlinked. A row linked to a code site records that file's hash, so it is stale after the file changes until the import is repeated.

### Database attributes, sqlcommenter and what a source dropped (#608, FR2205 to FR2209)

- A span also gives `db.collection.name` (the table, preferred over the one found by pattern; a statement that names several tables keeps the list with the collection among them), `db.operation.name` (the operation), `db.query.summary` and `db.stored_procedure.name`. A span with none of the query text is still one query, by its summary, its procedure (`call <name>`), or its operation and collection.
- A trailing sqlcommenter comment (`/*controller='ProductService',action='prices',route='%2Fp'*/`) on a span statement or a slow-log entry names the code site, `controller#action` else the route, linked as evidence `comment` after the span's own `code.*` attributes. The comment is stripped before fingerprinting. Only `controller`, `action`, `route`, `framework`, `application` and `db_driver` are stored as `tags`; the SQL is normalised at import and neither a literal nor a per-request tag such as `traceparent` is kept. A `pg_stat_statements` export keeps one text per row, so it gets no comment site.
- `truncated` marks a statement cut off in its source (an ellipsis, or a quote, comment or parenthesis left open): its tables and columns may be incomplete, and the full text is another fingerprint.
- `--format mysql-digest` reads `events_statements_summary_by_digest` rows (`DIGEST`, `DIGEST_TEXT`, `COUNT_STAR`, `SUM_TIMER_WAIT`, `MIN_TIMER_WAIT`, `MAX_TIMER_WAIT`, picoseconds), JSON or CSV. The row with no digest counts the statements that overflowed the digest table, recorded as `overflow`. A `pg_stat_statements` JSON object may carry `dealloc` (from `pg_stat_statements_info`), the entries evicted. The answer says a query missing from a source that evicted or overflowed statements may have run.
- Statistics are per server and replicas differ, so each source and window records its `servers`: a span's `server.address` and port, `server` in a JSON export, or `--server`. A window with none says so.
- Rows are fingerprinted by normalised text, never by `queryid`, which differs across servers, roles and versions.

`get_query_observations({table?})` (profile `extra`) answers per table: the observed `queries` with counts and latency, each with its code `site` and how it was linked (`span`, `parent_span`, or `shape`, an inference when a select names exactly the columns of one static TypeORM load), the `observed_only` queries with no code site found (with `candidates` when several loads matched alike), and the static `sites` that query the table (TypeORM loads, and code referencing the table or its `DbSet`), each `observed`, `stale` or `static_only`. Queries that name no table are in `no_table`. `static_only` and `observed_only` are limits of the imported windows, not findings that code is dead or that a query cannot run.

### N+1 and unbounded queries (#613, FR4100 to FR4109)

A query in a loop is the commonest way a page becomes slow, and it is visible from two sides. Proofmesh reports each code site and kind (`n_plus_one`, `unbounded_query`) once, with a verdict:

- `static_only`: a TypeORM, Prisma or SQLAlchemy load inside a `for`, `while` or `do` loop or an iteration callback (`n_plus_one`), or a TypeORM `find`, `findBy` or `getMany`, a Prisma `findMany` or a SQLAlchemy `.all()` with no `take` or `limit` (`unbounded_query`; Python loops are a `for` or `while` body or a comprehension's element expression, and a bare iteration of a query is not seen), in code an endpoint or job reaches through resolved calls. This side is `inferred`: the loop and the bound are read from source by pattern. Entity Framework Core is not covered: `get_orm_loads` lists no EF load. Code no endpoint reaches is not reported; `get_orm_loads` still shows `in_loop` and `unbounded` for it.
- `observed_only`: a trace has five or more sequential spans of one normalised statement under one parent span (the threshold of Sentry's N+1 detector), linked to a code site as any query is. Parallel spans, fewer than five, and spans without a parent are not counted. A loop that sits in a caller of the code that queries is found this way.
- `both`: the code and a trace agree.

`get_query_observations` carries them as `patterns`, and `get_findings` lists the same sites as findings of import `proofmesh`. Each query row also has `repeats` (`runs`, `max_run`) when it had such a run. An observed unbounded query is not detected: spans carry no row counts.

## Query plans and index usage (#615, FR5500 to FR5509)

Import the plans the database chose and the counters it kept, from files you provide. Nothing is fetched and nothing connects.

```sh
proofmesh observe import-plans shop postgres.log --server pg-primary
proofmesh observe import-index-usage shop pg_stat_user_indexes.csv --format pg-stat --server pg-primary
proofmesh observe import-index-usage shop pg_stat_user_tables.json --format pg-stat --source tables
proofmesh observe import-index-usage shop unused.json --format mysql-unused-indexes --server mysql-1
```

- `import-plans` reads a PostgreSQL `auto_explain` log in the text or JSON format (and a file of `EXPLAIN (FORMAT JSON)` documents with `Query Text`). Per statement fingerprint (the same `q_<16 hex>` as the query imports) and table it keeps the sequential scans, and the index scans with their index name, as the number of plans, the rows the filter removed, the summed statement duration and the column names the filter used. The filter and the statement's literals are never stored: the statement is kept only as the normalised text of the query import. Entries need `log_analyze` for the removed rows; without it they are 0.
- `import-index-usage --format pg-stat` reads `pg_stat_user_indexes` rows (`relname`, `indexrelname`, `idx_scan`, `idx_tup_read`, `idx_tup_fetch`) and `pg_stat_user_tables` rows (`relname`, `seq_scan`, `seq_tup_read`, `idx_scan`, `n_live_tup`) as a JSON array, `{"rows": [...]}` with optional `server` and `stats_reset` (the window's start), or CSV. `--format mysql-unused-indexes` reads `sys.schema_unused_indexes` rows. Counters run from the last statistics reset and differ per server, so each import records its server and window; the same source, window and server replaces the earlier rows.
- `get_table_reach` rows with an import carry `access`: `scans` (each with the filter columns and their column symbols, the index symbol for an index scan, and the calls and code sites of imported query rows with the same fingerprint), `index_usage` (scans, `unused` when there was none in the window, `enforces_constraint` when the schema declares the index unique or primary, its columns and index symbol) and `table_usage`.
- A sequential scan with a filter has a `status`. `candidate_no_covering_index`: the schema section declares the table's indexes and none leads with a filter column. `covering_index_exists`: one does, and the planner scanned anyway. `schema_unknown`: no DDL or migration declares the table. A candidate is not advice: the scan may be right for a small table or a filter that keeps most rows, an index that DDL files do not show may exist, and an expression or partial index is not matched. An unused index may enforce a constraint or serve a query outside the window.

## Deployment events (#592, FR4300 to FR4309)

A fact holds in production from deploy time, not commit time, so a window of observations is joined to the commit that was live during it. Import the deploys from a file you provide; nothing is fetched.

```bash
proofmesh observe import-deploys shop-workspace deploys.json
proofmesh observe import-deploys shop deploys.csv --source ci-deploys
```

- The file is a JSON array of `{service, env, commit, deployed_at}`, an object with `deployments` (and optionally `source`), or CSV with the header `service,env,commit,deployed_at` (`schemas/deploys/0.1.schema.json`; `commit` is 7 to 64 hex digits, `deployed_at` an RFC 3339 date-time with an offset). An invalid file is refused with nothing stored. Importing the same source again replaces its events.
- The argument is a workspace or a repository. Each event's `service` goes through the service identity map (`.proofmesh/services.yaml`, above) to the repository that declares it, by the service id, its name, a workload, a telemetry name or an alias. A name the map does not give exactly once is listed and not stored. In a single repository with no map in scope, a service named like the repository is that repository's.
- `get_query_observations` gives each import window a `deployed` section, and the `runtime` section of `find_practice` and `check_conformance` gives one for the span of its observations: per service and environment, the deploy live when the window opened and each deploy inside it, with `matches_snapshot` (whether it is the commit the static facts were read from). `known` is false, and `note` says so, when no imported deploy precedes the window or none is imported at all: the static sites may then describe code that was not running. A deploy inside the window means the observations mix more than one commit.
- The entities and utopia exports add `environments` to each summary fact, beside its commit time (`valid_from` is still the commit time): per service and environment, `valid_from` (when the fact's commit was deployed) and `valid_to` (the next deploy of another commit, `null` while it is live). A rollback is a second entry. `[]` means deploys are imported and this commit was never deployed; `null` means none are imported. In utopia they are the qualifiers `deployed:<service>:<env>` as `from/to`. Environments and deploy times leave only under the allowlist's `deployment` kind for a listed repository (`operations.md`); otherwise they are counted under `withheld.kinds.deployment`. An increment (`--since`) compares the environments of the two snapshots' commits against the deploys imported now.
- A deploy event says what went live and when, not that it ran or that every instance took it: a staged rollout or a canary is one event per environment you give. Catalog migration 0033.
