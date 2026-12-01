// `proofmesh observe`: a person imports runtime observations from a metrics file in the Proofmesh schema (A9, A30), or a coverage report a
// test run wrote (#241). Nothing connects anywhere and nothing runs.
import type { CallInput } from '../observations/otlp.js'
import { resolveCalls, symbolResolver, type End } from '../observations/calls.js'
import { readDeploys } from '../observations/deploys.js'
import { loadServiceMap, mapTelemetry, servicesNamed, type Observed } from '../services/identity.js'
import { telemetryNames } from '../observations/services.js'
import { QUERY_FORMATS, readQueries, type QueryFormat } from '../observations/queries.js'
import { readPlans } from '../observations/plans.js'
import { readIndexUsage, USAGE_FORMATS, type UsageFormat } from '../observations/index-usage.js'
import { mapComponents, METRIC_FORMATS, readMetrics, type MetricFormat } from '../observations/resilience.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { sha256File } from '../core/hash.js'
import { check } from '../core/schemas.js'
import { FORMATS, matchPaths, readCoverage, type Format, type Report } from '../coverage/read.js'
import { noSnapshot, type Catalog, type CoverageImportRecord, type PropertyReadInput, type RepositoryRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'

type ObservationsFile = { schema_version?: string; source: string; window: { from: string; to: string }; repository?: string; counts: Array<{ subject: { kind: string; name: string }; metric: string; value: number }>; property_reads?: PropertyReadInput[]; calls?: CallInput[] }

/** Reads and validates an observations file of any supported version; the schema checks shape, and the window's dates are checked here because formats are not validated. */
export function readObservations(file: string): ObservationsFile {
  let json: ObservationsFile
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a JSON file: ${(e as Error).message}`) }
  const version = ['0.1', '0.2', '0.3', '0.4'].includes(String(json?.schema_version)) ? String(json.schema_version) : '0.3'
  const problem = check(`observations/${version}.schema.json`, json)
  if (problem) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not an observations file (schema ${version}): ${problem}`)
  const from = Date.parse(json.window.from), to = Date.parse(json.window.to)
  if (Number.isNaN(from) || Number.isNaN(to)) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: window.from and window.to must be RFC 3339 date-times`)
  if (from > to) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: window.from is after window.to`)
  json.counts ??= []
  return json
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
/** Executable and hit lines over the given report paths. */
const counted = (report: Report, paths: Iterable<string>) => {
  let lines = 0, hit = 0
  for (const p of paths) { const f = report.get(p)!; lines += f.lines.size; hit += new Set([...f.tests.values()].flatMap((h) => [...h])).size }
  return `${hit} of ${lines} lines covered`
}

/**
 * proofmesh observe import <repository> <file> --format F (FR2060, FR2061): the report's paths matched to the current snapshot's files, each
 * stored with its content hash there. With --test the report is that one test's: it replaces the test's lines in the source's import and keeps the rest.
 */
function importCoverage(catalog: Catalog, repository: string, file: string, format: Format, flags: { source?: string; test?: string; strip?: string }): number {
  const repo = catalog.repository(repository)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
  const report = readCoverage(file, format, flags.test)
  const snapshot = catalog.currentSnapshot(repo.id)
  if (!snapshot) throw noSnapshot(catalog, repo.id)
  const db = openSnapshot(catalog, snapshot)
  let hashes: Map<string, string>
  try { hashes = new Map((db.prepare("select path, content_hash from file where disposition = 'indexed'").all() as Array<{ path: string; content_hash: string | null }>).map((f) => [f.path, f.content_hash ?? ''])) } finally { db.close() }
  const { matched, unmatched } = matchPaths([...report.keys()], [...hashes.keys()], flags.strip)
  const source = flags.source ?? path.basename(file).replace(/\.[^.]*$/, '')
  if (!source) throw new ProofmeshError('INVALID_ARGUMENT', '--source takes a name')
  const prior = flags.test === undefined ? undefined : catalog.coverageImports(repo.id).find((c) => c.source === source)
  const files: CoverageImportRecord['files'] = {}
  if (prior) for (const [p, f] of Object.entries(prior.files)) files[p] = { ...f, tests: Object.fromEntries(Object.entries(f.tests).filter(([t]) => t !== flags.test)) }
  const sorted = (xs: Iterable<number>) => [...new Set(xs)].sort((a, b) => a - b)
  for (const [raw, p] of matched) {
    const r = report.get(raw)!, hash = hashes.get(p)!
    // Lines kept from an earlier import of the source are of the same file content only.
    const had = files[p]?.hash === hash ? files[p]! : { hash, lines: [], tests: {} }
    const tests = { ...had.tests }
    for (const [t, hits] of r.tests) tests[t] = sorted([...(tests[t] ?? []), ...hits])
    files[p] = { hash, lines: sorted([...had.lines, ...r.lines]), tests }
  }
  const mtime = fs.statSync(file).mtime.toISOString()
  const c = catalog.addCoverage(repo.id, { source, format, path: file, sha256: sha256File(file), window: { from: mtime, to: mtime }, files, unmatched }, os.userInfo().username)
  const notIn = unmatched.filter((u) => u.reason === 'not_in_snapshot').length
  console.log(`Coverage report ${path.basename(file)} (${format}) imported for ${repo.name} as source ${c.source}: ${plural(matched.size, 'file')} matched, ${notIn} not in the snapshot, ${unmatched.length - notIn} ambiguous; ${counted(report, matched.keys())}; by ${c.imported_by} at ${c.imported_at}`)
  for (const u of unmatched) console.log(`  ${u.path}: ${u.reason}${u.candidates.length ? ` (${u.candidates.join(', ')})` : ''}`)
  console.log('Proofmesh runs no test. Coverage is shown beside static test reach as what that run executed; after an edit to a file its coverage is stale until you import a new report.')
  return 0
}

/**
 * The service names of the spans an OTLP query file holds (#638), as `services check` reads a trace: each is mapped through the service identity map of the repository and the members of its workspaces,
 * read from their snapshots, and one the map gives to another repository, gives to two services, does not declare or leaves as `unknown_service` is listed, never matched by similarity. Nothing is dropped.
 */
function serviceNames(catalog: Catalog, repo: RepositoryRow, file: string): string[] {
  const scope = new Map([repo, ...catalog.workspaces().filter((w) => w.members.includes(repo.id)).flatMap((w) => w.members.map((id) => catalog.repository(id)))].map((r) => [r.id, r]))
  const indexed = [...scope.values()].filter((r) => catalog.currentSnapshot(r.id))
  const report = mapTelemetry(loadServiceMap(catalog, indexed), telemetryNames(file))
  const label = (o: Observed) => `${o.namespace ? `${o.namespace}/` : ''}${o.name} (${o.spans} spans)`
  const lines = [`  service names: ${report.mapped.length} mapped, ${report.unmapped.length} not in the service map, ${report.unknown_service.length} unknown_service, ${report.clashes.length} clashes${indexed.length < scope.size ? `; ${scope.size - indexed.length} repositories have no snapshot, so their maps were not read` : ''}`]
  for (const m of report.mapped) lines.push(`    ${label(m)} -> ${m.service}${m.repository === repo.name ? '' : `: declared for ${m.repository}, not ${repo.name}`}`)
  for (const u of report.unknown_service) lines.push(`    unknown_service: ${label(u)}: the emitter set no service.name`)
  for (const c of report.clashes) lines.push(`    clash: ${label(c)} is declared by ${c.services.join(', ')}`)
  for (const u of report.unmapped) lines.push(`    unmapped: ${label(u)}: for review, declare it in a services.yaml`)
  return lines
}

/** proofmesh observe import-queries <repository> <file> --format F (FR2190 to FR2193): statements fingerprinted, each span's code site resolved against the snapshot, the source and window replaced. */
function importQueries(catalog: Catalog, repository: string, file: string, format: QueryFormat, flags: { source?: string; from?: string; to?: string; server?: string }): number {
  const repo = catalog.repository(repository)
  const q = readQueries(file, format, flags)
  // Read before anything is stored: a service map that is invalid stops the import rather than following it.
  const names = format === 'otlp-json' ? serviceNames(catalog, repo, file) : []
  const { resolve, close } = symbolResolver(catalog, repo)
  const sites = new Map<string, End>(), failed = new Map<string, string>()
  try {
    for (const raw of new Set(q.queries.flatMap((r) => (r.site ? [r.site] : [])))) {
      const r = resolve(raw)
      if ('symbol' in r) sites.set(raw, r.symbol)
      else failed.set(raw, r.reason)
    }
  } finally { close() }
  const r = catalog.importQueries(repo.id, q, sites, os.userInfo().username)
  console.log(`${plural(r.written, 'query row')} imported for ${repo.name} from ${q.source} (${format}), window ${q.window.from} to ${q.window.to}${r.replaced ? `, replacing ${r.replaced}` : ''}; ${sites.size} code sites resolved, ${failed.size} not${q.skipped ? `; ${plural(q.skipped, 'statement')} skipped (no calls, too long or no privilege to read)` : ''}; ${q.servers.length ? `server ${q.servers.join(', ')}` : 'server not recorded (pass --server)'}`)
  const cut = q.queries.filter((r) => r.truncated).length
  if (cut) console.log(`  ${plural(cut, 'statement')} cut off in the source: tables and columns may be missing`)
  if (q.dealloc) console.log(`  ${q.dealloc} pg_stat_statements entries evicted (dealloc): queries may have run that this file does not show`)
  if (q.overflow) console.log(`  ${plural(q.overflow.calls, 'call')} counted under no digest (MySQL overflow): queries ran that this file does not show`)
  for (const [name, why] of failed) console.log(`  ${name}: ${why}`)
  for (const line of names) console.log(line)
  console.log('Observed queries describe what ran in that window, never what cannot run. Tables and columns are read from the statement text by pattern; a query is linked to code only when a span names the code or its load matches a static ORM query shape.')
  return 0
}

/** proofmesh observe import-plans <repository> <file> (FR5500 to FR5503): an auto_explain log (text or JSON) read for the scans of each fingerprinted statement; filter text and literals are not stored. */
function importPlans(catalog: Catalog, repository: string, file: string, flags: { source?: string; from?: string; to?: string; server?: string }): number {
  const repo = catalog.repository(repository)
  const p = readPlans(file, flags)
  const r = catalog.importPlans(repo.id, p, os.userInfo().username)
  const seq = p.scans.filter((x) => x.node === 'seq_scan').length
  console.log(`${plural(r.written, 'scan row')} imported for ${repo.name} from ${p.source} (auto_explain), window ${p.window.from} to ${p.window.to}${r.replaced ? `, replacing ${r.replaced}` : ''}; ${plural(p.plans, 'plan')} read, ${seq} sequential, ${p.skipped} skipped${p.servers.length ? `, server ${p.servers[0]}` : ', no server recorded'}`)
  console.log('A plan shows what the planner chose for one execution. A sequential scan is not a fault, and "no index covers the filter" is a candidate to look at, never advice.')
  return 0
}

/** proofmesh observe import-index-usage <repository> <file> --format pg-stat|mysql-unused-indexes (FR5504 to FR5506). */
function importIndexUsage(catalog: Catalog, repository: string, file: string, format: UsageFormat, flags: { source?: string; from?: string; to?: string; server?: string }): number {
  const repo = catalog.repository(repository)
  const u = readIndexUsage(file, format, flags)
  const r = catalog.importIndexUsage(repo.id, u, os.userInfo().username)
  const indexes = u.rows.filter((x) => x.index)
  console.log(`${plural(r.written, 'usage row')} imported for ${repo.name} from ${u.source} (${format}), window ${u.window.from} to ${u.window.to}${r.replaced ? `, replacing ${r.replaced}` : ''}; ${indexes.length} indexes, ${indexes.filter((x) => x.scans === 0).length} never scanned${u.servers.length ? `, server ${u.servers[0]}` : ', no server recorded'}`)
  console.log('Counters run from the last statistics reset, per server (a replica has its own). An index never scanned in the window may enforce a constraint or serve a rarer query.')
  return 0
}

/** proofmesh observe import-metrics <repository> <file> --format otlp-metrics|prometheus (FR4600 to FR4603): breaker and retry components, each mapped to a service only by an exact declaration of the identity map. */
function importMetrics(catalog: Catalog, repository: string, file: string, format: MetricFormat, flags: { source?: string; from?: string; to?: string }): number {
  const repo = catalog.repository(repository)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
  const m = readMetrics(file, format)
  if (!m.components.length) throw new ProofmeshError('INVALID_ARGUMENT', `${file} holds no Resilience4j or Polly breaker or retry metric Proofmesh reads (resilience4j.circuitbreaker.*, resilience4j.retry.calls, resilience.polly.*)`)
  // A snapshot with no timestamps is dated by the file; counters then run from an unknown start, so give --from.
  const at = fs.statSync(file).mtime.toISOString(), window = { from: flags.from ?? m.window?.from ?? flags.to ?? at, to: flags.to ?? m.window?.to ?? flags.from ?? at }
  if (Number.isNaN(Date.parse(window.from)) || Number.isNaN(Date.parse(window.to)) || Date.parse(window.from) > Date.parse(window.to)) throw new ProofmeshError('INVALID_ARGUMENT', '--from and --to take RFC 3339 date-times, from not after to')
  const source = flags.source ?? path.basename(file)
  const mapped = mapComponents(catalog, repo, m.components)
  const r = catalog.importResilience(source, window, mapped.rows, os.userInfo().username)
  console.log(`${plural(r.written, 'resilience component')} imported for ${repo.name} from ${source} (${format}), window ${window.from} to ${window.to}${r.replaced ? `, replacing ${r.replaced}` : ''}; ${mapped.rows.filter((x) => x.service).length} mapped to a service, ${mapped.unmapped.length} service label${mapped.unmapped.length === 1 ? '' : 's'} not in the identity map, ${mapped.skipped.length} skipped`)
  for (const e of mapped.elsewhere) console.log(`  ${e.label}: stored for ${e.repository}`)
  for (const u of mapped.unmapped) console.log(`  unmapped: ${u}: kept with ${repo.name} and claimed for no service; declare it in a services.yaml`)
  for (const k of mapped.skipped) console.log(`  skipped ${k.label}: ${k.why}`)
  console.log('Metric counters count every call, but a snapshot says nothing before its window. A Polly strategy that never fired emits no metric, so Polly metrics can show that a protection fired and never that it did not.')
  return 0
}

/**
 * proofmesh observe import-deploys <workspace | repository> <file> (FR4300 to FR4303): each event's service name is mapped through the service identity map (#590) to the repository
 * that declares it; a name the map does not give once is listed and not stored. In a lone repository with no map, a service named like the repository is that repository's.
 */
function importDeploys(catalog: Catalog, scope: string, file: string, flags: { source?: string }): number {
  const ws = catalog.workspaces().find((w) => w.name === scope)
  const repos = ws ? ws.members.map((id) => catalog.repository(id)) : [catalog.repository(scope)]
  const doc = readDeploys(file), map = loadServiceMap(catalog, repos)
  const source = flags.source ?? doc.source ?? path.basename(file).replace(/\.[^.]*$/, '')
  if (!source) throw new ProofmeshError('INVALID_ARGUMENT', '--source takes a name')
  const by = new Map<string, Array<{ service: string; env: string; commit: string; deployed_at: string }>>(), unmapped = new Map<string, string>()
  for (const e of doc.deployments) {
    const hit = servicesNamed(map, e.service), repo = hit.length === 1 ? repos.find((r) => r.name === hit[0]!.repository) : !map.services.length && !ws && e.service === repos[0]!.name ? repos[0] : undefined
    if (!repo) { unmapped.set(e.service, hit.length > 1 ? `ambiguous: ${hit.map((s) => s.id).join(', ')}` : hit.length ? `${hit[0]!.repository} is not in scope` : 'not in the service map (declare it in .proofmesh/services.yaml)'); continue }
    by.set(repo.id, [...(by.get(repo.id) ?? []), { ...e, service: hit[0]?.id ?? e.service }])
  }
  const r = catalog.importDeployments(source, by, os.userInfo().username)
  console.log(`${plural(r.written, 'deployment event')} imported from ${source} for ${plural(by.size, 'repository')}${r.replaced ? `, replacing ${r.replaced}` : ''}; ${plural(doc.deployments.length - [...by.values()].reduce((n, v) => n + v.length, 0), 'event')} skipped, service not mapped`)
  for (const [name, why] of unmapped) console.log(`  ${name}: ${why}`)
  console.log('A deployment event says what went live and when, not that the code ran: observations and exports name the commit live in their window, and say when no deploy covers it.')
  return 0
}

export function observe(catalog: Catalog, opts: string[], take: (args: string[], flag: string) => string | undefined): number {
  const format = take(opts, '--format'), source = take(opts, '--source'), server = take(opts, '--server'), test = take(opts, '--test'), strip = take(opts, '--strip-prefix'), from = take(opts, '--from'), to = take(opts, '--to'), rate = take(opts, '--sample-rate')
  if (rate !== undefined && !(Number(rate) > 0 && Number(rate) <= 1)) throw new ProofmeshError('INVALID_ARGUMENT', `--sample-rate takes a fraction above 0 and at most 1 (the share of traces kept); got ${rate}`)
  if (opts[0] === 'import-deploys' && opts[1] && opts[2]) return importDeploys(catalog, opts[1], path.resolve(opts[2]), { source })
  if (opts[0] === 'import-plans' && opts[1] && opts[2]) {
    if (format !== undefined && format !== 'auto-explain') throw new ProofmeshError('INVALID_ARGUMENT', `--format takes auto-explain (text or JSON, detected); got ${format}`)
    return importPlans(catalog, opts[1], path.resolve(opts[2]), { source, from, to, server })
  }
  if (opts[0] === 'import-index-usage' && opts[1] && opts[2]) {
    if (!(USAGE_FORMATS as readonly string[]).includes(format ?? '')) throw new ProofmeshError('INVALID_ARGUMENT', `--format takes ${USAGE_FORMATS.join(', ')}; got ${format}`)
    return importIndexUsage(catalog, opts[1], path.resolve(opts[2]), format as UsageFormat, { source, from, to, server })
  }
  if (opts[0] === 'import-metrics' && opts[1] && opts[2]) {
    if (!(METRIC_FORMATS as readonly string[]).includes(format ?? '')) throw new ProofmeshError('INVALID_ARGUMENT', `--format takes ${METRIC_FORMATS.join(', ')}; got ${format}`)
    return importMetrics(catalog, opts[1], path.resolve(opts[2]), format as MetricFormat, { source, from, to })
  }
  if (opts[0] === 'import-queries' && opts[1] && opts[2]) {
    if (!(QUERY_FORMATS as readonly string[]).includes(format ?? '')) throw new ProofmeshError('INVALID_ARGUMENT', `--format takes ${QUERY_FORMATS.join(', ')}; got ${format}`)
    return importQueries(catalog, opts[1], path.resolve(opts[2]), format as QueryFormat, { source, from, to, server })
  }
  if (format !== undefined && !(FORMATS as readonly string[]).includes(format)) throw new ProofmeshError('INVALID_ARGUMENT', `--format takes lcov, cobertura, jacoco or go-cover; got ${format}`)
  if (format && opts[0] === 'validate' && opts[1]) {
    const file = path.resolve(opts[1]), report = readCoverage(file, format as Format, test)
    const tests = new Set([...report.values()].flatMap((f) => [...f.tests.keys()].filter(Boolean)))
    console.log(`${file} is a valid ${format} coverage report: ${plural(report.size, 'file')}, ${counted(report, report.keys())}, ${plural(tests.size, 'test')} named`)
    return 0
  }
  if (format && opts[0] === 'import' && opts[1] && opts[2]) return importCoverage(catalog, opts[1], path.resolve(opts[2]), format as Format, { source, test, strip })
  if (opts[0] === 'validate' && opts[1]) {
    const file = path.resolve(opts[1]), json = readObservations(file)
    const kinds = (json.property_reads ?? []).reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.read_kind ?? 'application']: (acc[r.read_kind ?? 'application'] ?? 0) + 1 }), {})
    console.log(`${file} is a valid observations ${json.schema_version ?? '0.3'} file: ${json.counts.length} counts, ${json.calls ? `${json.calls.length} call pairs, ` : ''}${json.property_reads?.length ?? 0} property reads${Object.keys(kinds).length ? ` (${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}, window ${json.window.from} to ${json.window.to}, source ${json.source}`)
    return 0
  }
  if (opts[0] === 'import' && opts[1] && opts[2]) {
    const repo = catalog.repository(opts[1]), file = path.resolve(opts[2])
    const json = readObservations(file)
    if (json.repository && json.repository !== repo.name && json.repository !== repo.id) throw new ProofmeshError('INVALID_ARGUMENT', `${file} names repository ${json.repository}, not ${repo.name}`)
    const { pairs, failures } = resolveCalls(catalog, repo, json.calls ?? [])
    const r = catalog.importObservations(repo.id, { ...json, resolved_calls: pairs, ...(rate ? { sample_rate: Number(rate) } : {}) }, os.userInfo().username)
    if (json.calls) {
      const ambiguous = [...failures.values()].filter(r => r.reason === 'ambiguous').length
      console.log(`${pairs.length} call pairs resolved, ${ambiguous} ambiguous names, ${failures.size - ambiguous} not indexed`)
      for (const [name, f] of failures) console.log(`  ${name}: ${f.reason} ${f.candidates.join(', ')}`.trimEnd())
    }
    const reads = json.property_reads?.length ?? 0
    console.log(`${r.written} observations imported for ${repo.name} from ${json.source}, window ${json.window.from} to ${json.window.to}${rate ? `, sample rate ${rate}` : ''}${reads ? ` (${reads} property reads)` : ''}${r.replaced ? `, replacing ${r.replaced}` : ''}`)
    console.log('Observations are reported beside static facts as what was observed in that window, never as load derived from code, and never join snapshot identity.')
    return 0
  }
  if (opts[0] === 'list' && opts[1]) {
    const repo = catalog.repository(opts[1])
    const groups = new Map<string, { count: number; by: string; at: string }>()
    for (const o of [...catalog.observations(repo.id), ...catalog.allPropertyReads(repo.id), ...(catalog.db.prepare('select source,window_from,window_to,imported_by,imported_at from observation_call where repository_id=? union all select source,window_from,window_to,imported_by,imported_at from observation_query where repository_id=? union all select source,window_from,window_to,imported_by,imported_at from observation_resilience where repository_id=? union all select source,window_from,window_to,imported_by,imported_at from observation_plan where repository_id=? union all select source,window_from,window_to,imported_by,imported_at from observation_index_usage where repository_id=?').all(repo.id, repo.id, repo.id, repo.id, repo.id) as ReturnType<Catalog['observations']>)]) {
      const k = `${o.source}  ${o.window_from} to ${o.window_to}`
      const g = groups.get(k) ?? { count: 0, by: o.imported_by, at: o.imported_at }
      g.count++; groups.set(k, g)
    }
    const coverage = catalog.coverageImports(repo.id)
    if (!groups.size && !coverage.length) console.log(`no observations imported for ${repo.name}`)
    for (const [k, g] of groups) console.log(`${k}  ${g.count} counts  by ${g.by} at ${g.at}`)
    for (const c of coverage) console.log(`${c.source}  ${c.format}  ${c.path}  ${plural(Object.keys(c.files).length, 'file')} matched, ${c.unmatched.length} not matched  by ${c.imported_by} at ${c.imported_at}`)
    return 0
  }
  throw new ProofmeshError('INVALID_ARGUMENT', 'usage: proofmesh observe import <repository> <file.json> [--sample-rate R] | observe import-metrics <repository> <file> --format otlp-metrics|prometheus [--source NAME] [--from T --to T] | observe import <repository> <report> --format lcov|cobertura|jacoco|go-cover [--source NAME] [--test NAME] [--strip-prefix P] | observe import-queries <repository> <file> --format otlp-json|pg-stat-statements|mysql-digest|slow-log [--source NAME] [--server NAME] [--from T --to T] | observe import-plans <repository> <file> [--source NAME] [--server NAME] [--from T --to T] | observe import-index-usage <repository> <file> --format pg-stat|mysql-unused-indexes [--source NAME] [--server NAME] [--from T --to T] | observe import-deploys <workspace | repository> <file.json | file.csv> [--source NAME] | observe list <repository> | observe validate <file.json> | observe validate <report> --format F')
}
