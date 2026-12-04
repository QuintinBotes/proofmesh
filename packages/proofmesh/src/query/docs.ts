// `proofmesh docs` (#607, FR5700 to FR5706): an architecture and API spec rendered from a snapshot's graph, in Markdown. Nothing is written
// in prose by a model and nothing is invented: every statement is a row the query tools return, cited at the file and line they give, and
// whatever the graph could not say is listed under Limits. The same snapshot renders the same text.
import { ProofmeshError } from '../core/errors.js'
import { Catalog, noSnapshot } from '../meshstore/catalog.js'
import { SERVICE_MAP } from '../indexer/discovery.js'
import { loadServiceMap, snapshotText } from '../services/identity.js'
import { terrainArea } from './galaxy.js'
import { runTool } from './tools.js'

type Node = { id: string; kind: string; name: string; path?: string; line?: number }
type Rel = { type: string; from: string; to: string; from_name: string; to_name: string; path: string; line: number; basis: string }
type Row = { values: unknown[]; inferred?: boolean }
type Docs = { snapshot: { id: string; commit: string | null; ref: string | null }; files: Record<string, string> }

const MAX_ROWS = 50000, MAX_TABLES = 200, MAX_RULES_PER_AREA = 25, MAX_CITES = 5
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const cite = (path: string | undefined, line: number | undefined) => `\`${path}:${line ?? 1}\``
const code = (s: string) => `\`${s.replace(/\s+/g, ' ').replace(/`/g, "'")}\``
const bySite = (a: { path: string; line: number }, b: { path: string; line: number }) => cmp(a.path, b.path) || a.line - b.line
/** The first few sites of a group, each cited, and how many more the group holds. */
const sites = (xs: string[]) => xs.slice(0, MAX_CITES).join('; ') + (xs.length > MAX_CITES ? `; ${xs.length - MAX_CITES} more` : '')
const group = <T>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]); return [...m].sort((a, b) => cmp(a[0], b[0])) }

export function renderDocs(dataDir: string, repository: string): Docs {
  const catalog = Catalog.open(dataDir)
  let repo, snap, services, yaml
  try {
    repo = catalog.repository(repository)
    snap = catalog.currentSnapshot(repo.id)
    if (!snap) throw noSnapshot(catalog, repo.id)
    services = loadServiceMap(catalog, [repo]).services
    yaml = snapshotText(catalog, repo, snap)
  } finally { catalog.close() }

  const archLimits: string[] = [], apiLimits: string[] = []
  let limits = archLimits
  let at: Docs['snapshot'] | undefined
  const ask = (tool: string, input: Record<string, unknown>, label: string) => {
    const env = runTool(dataDir, tool, { repository_id: repo.id, snapshot_id: snap.id, envelope: 'full', ...input })
    if (env.completion?.truncated) limits.push(`${label} stopped at ${env.completion.stop_reasons.join(', ')}, so what it lists is a lower bound.`)
    at ??= { id: env.snapshot!.id, commit: env.snapshot!.commit ?? null, ref: env.snapshot!.ref ?? null }
    return env.data as Record<string, any>
  }
  const rows = (query: string, label: string) => (ask('query_graph', { query, limits: { max_rows: MAX_ROWS } }, label).rows as Row[])
  const nodes = (kind: string) => rows(`MATCH (n:${kind}) WHERE NOT n.test RETURN n`, `The ${kind} listing`).map((r) => r.values[0] as Node).sort((a, b) => cmp(a.path ?? '', b.path ?? '') || (a.line ?? 0) - (b.line ?? 0) || cmp(a.name, b.name))
  const rels = (type: string, label = type) => rows(`MATCH (a)-[r:${type}]->(b) WHERE NOT a.test RETURN a, r, b`, `The ${label} relationships`).map((r) => ({ a: r.values[0] as Node, r: r.values[1] as Rel, b: r.values[2] as Node, inferred: r.inferred === true })).sort((x, y) => bySite(x.r, y.r) || cmp(x.r.from_name + x.r.to_name, y.r.from_name + y.r.to_name))
  const tag = (inferred: boolean) => (inferred ? ' (inferred)' : '')

  // Areas and the dependencies between them.
  const files = rows("MATCH (f:file) WHERE NOT f.test AND f.disposition = 'indexed' RETURN f", 'The file listing').map((r) => r.values[0] as Node).sort((a, b) => cmp(a.path!, b.path!))
  const areas = group(files, (f) => terrainArea(f.path!))
  const deps = new Map<string, Array<{ path: string; line: number; type: string; inferred: boolean }>>()
  // One row per file pair, type and basis with its count and lines, not one per edge: a large repository has too many edges to return (#1100).
  const depsLimitsAt = limits.length
  for (const r of rows('MATCH (a)-[r:imports|depends_on]->(b) WHERE NOT a.test AND NOT b.test RETURN a.path, b.path, type(r), r.basis, r.path, count(*), collect(r.line)', 'The import and project dependency relationships')) {
    const [from, to, type, basis, at, , lines] = r.values as [string | null, string | null, string, string, string, number, number[]]
    if (!from || !to || terrainArea(from) === terrainArea(to)) continue
    const key = `${terrainArea(from)}\u0000${terrainArea(to)}`
    deps.set(key, [...(deps.get(key) ?? []), ...lines.map((l) => ({ path: at, line: l, type, inferred: basis === 'inferred' }))])
  }
  const depsLimits = limits.slice(depsLimitsAt)

  const arch: string[] = ['## Areas', '']
  for (const [area, fs] of areas) arch.push(`- ${code(area)}: ${fs.length} indexed ${fs.length === 1 ? 'file' : 'files'}, the first at ${cite(fs[0]!.path, 1)}`)
  if (!areas.length) limits.push('The snapshot has no indexed non-test file, so no area is listed.')
  arch.push('', '## Area dependencies', '')
  // A cut-short listing says so under the heading, where the reader looks, as well as under Limits.
  for (const l of depsLimits) arch.push(l, '')
  const depsAt = arch.length
  for (const [key, ds] of [...deps].sort((a, b) => cmp(a[0], b[0]))) {
    const [from, to] = key.split('\u0000') as [string, string], first = ds.sort(bySite)[0]!
    arch.push(`- ${code(from)} depends on ${code(to)} through ${ds.length} ${[...new Set(ds.map((d) => d.type))].sort().join(' and ')} ${ds.length === 1 ? 'site' : 'sites'}, the first at ${cite(first.path, first.line)}${tag(ds.every((d) => d.inferred))}`)
  }

  if (arch.length === depsAt) limits.push('No import or project dependency crosses from one area to another.')
  arch.push('', '## Service identity', '')
  const yamlLines = (yaml ?? '').split('\n')
  for (const s of services) {
    const line = Math.max(1, yamlLines.findIndex((l) => new RegExp(`^\\s*(-\\s*)?id:\\s*['"]?${s.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*$`).test(l)) + 1)
    arch.push(`- ${code(s.id)}: repository ${code(s.repository)}, path ${code(s.path)}${s.workloads.length ? `, workloads ${s.workloads.map(code).join(', ')}` : ''}, declared at ${cite(SERVICE_MAP, line)}`)
  }
  if (!services.length) limits.push(`No service is declared: ${SERVICE_MAP} is absent from the snapshot or lists none.`)

  arch.push('', '## Workloads, deploy files and jobs', '')
  const deployAt = arch.length
  for (const kind of ['workload', 'service', 'image', 'job']) for (const n of nodes(kind)) arch.push(`- ${kind} ${code(n.name)} at ${cite(n.path, n.line)}`)

  if (arch.length === deployAt) limits.push('No workload, deploy file, image or job is in the snapshot.')
  arch.push('', '## Environment variables', '')
  const envAt = arch.length
  const reads = rels('reads_env'), defs = rels('defines_env')
  for (const name of [...new Set([...reads, ...defs].map((x) => x.b.name))].sort(cmp)) {
    const r = reads.filter((x) => x.b.name === name), d = defs.filter((x) => x.b.name === name)
    arch.push(`- ${code(name)}${r.length ? `: read by ${sites(r.map((x) => `${code(x.a.name)} at ${cite(x.r.path, x.r.line)}`))}` : ''}${d.length ? `${r.length ? '; ' : ': '}set at ${sites(d.map((x) => cite(x.r.path, x.r.line)))}` : ''}`)
  }

  if (arch.length === envAt) limits.push('No environment variable is read or set in the snapshot.')
  arch.push('', '## Business-rule candidates, inferred', '', 'Each is a check that enforces a rule (find_rules); none was run and none is confirmed.', '')
  const found = ask('find_rules', { limits: { max_rows: MAX_ROWS } }, 'The business-rule listing') as { rules: Array<{ kind: string; enforcement: string; path: string; line: number; text: string; symbol: { qualified_name: string } | null }>; totals: { rules: number } }
  if (found.totals.rules > found.rules.length) limits.push(`${found.totals.rules - found.rules.length} business-rule candidates were beyond the row limit and are not listed.`)
  for (const [area, rs] of group(found.rules, (x) => terrainArea(x.path))) {
    arch.push(`### ${code(area)}`, '')
    for (const x of rs.slice(0, MAX_RULES_PER_AREA)) arch.push(`- ${x.kind} by ${x.enforcement}: ${code(x.text)}${x.symbol ? ` in ${code(x.symbol.qualified_name)}` : ''} at ${cite(x.path, x.line)} (inferred)`)
    if (rs.length > MAX_RULES_PER_AREA) limits.push(`${area}: ${rs.length - MAX_RULES_PER_AREA} of its ${rs.length} business-rule candidates are not listed.`)
    arch.push('')
  }

  // The API: endpoints, channels, tables.
  limits = apiLimits
  const api: string[] = ['## Endpoints', '']
  const endpointsAt = api.length
  const exposes = rels('exposes'), handled = new Set(exposes.map((x) => x.a.id))
  for (const x of exposes) api.push(`- ${code(x.a.name)} is handled by ${code(x.b.name)}${x.b.path ? ` (declared at ${cite(x.b.path, x.b.line)})` : ''}, routed at ${cite(x.r.path, x.r.line)}${tag(x.inferred)}`)
  const orphans = nodes('endpoint').filter((e) => !handled.has(e.id))
  for (const e of orphans) api.push(`- ${code(e.name)} declared at ${cite(e.path, e.line)}, its handler is not resolved`)
  if (orphans.length) limits.push(`${orphans.length} endpoints have no resolved handler.`)
  if (api.length === endpointsAt) limits.push('No endpoint is in the snapshot.')

  api.push('', '## Message channels', '')
  const channelsAt = api.length
  const published = rels('publishes'), consumed = rels('consumes')
  for (const [, xs] of group([...published, ...consumed], (x) => x.b.id)) {
    const p = xs.filter((x) => x.r.type === 'publishes'), c = xs.filter((x) => x.r.type === 'consumes')
    api.push(`- channel ${code(xs[0]!.b.name)}${p.length ? `: published by ${sites(p.map((x) => `${code(x.a.name)} at ${cite(x.r.path, x.r.line)}`))}` : ''}${c.length ? `${p.length ? '; ' : ': '}consumed by ${sites(c.map((x) => `${code(x.a.name)} at ${cite(x.r.path, x.r.line)}`))}` : ''}`)
  }
  if (api.length === channelsAt) limits.push('No channel is published or consumed in the snapshot.')
  limits.push('A channel whose name is not a compile-time constant is not listed; a publisher or consumer the adapters do not recognise is not listed.')
  for (const x of rels('handles')) api.push(`- ${code(x.a.name)} handles ${code(x.b.name)} at ${cite(x.r.path, x.r.line)}${tag(x.inferred)}`)

  api.push('', '## Tables', '')
  const tablesAt = api.length
  const tableNodes = nodes('table'), located = new Map([...tableNodes, ...nodes('endpoint'), ...nodes('job')].map((n) => [n.id, n]))
  const mapped = rels('maps_to')
  const orm = ask('get_orm_loads', {}, 'The ORM load and write listing') as { loads: Array<{ qualified_name: string; path: string; line: number; table: string | null; call: string }>; writes: Array<{ qualified_name: string; path: string; line: number; table: string | null; call: string }>; raw_sql: Array<{ qualified_name: string; path: string; line: number; op: string | null; tables: string[] }> }
  const names = [...new Set(tableNodes.map((t) => t.name))].sort(cmp)
  if (names.length > MAX_TABLES) limits.push(`${names.length - MAX_TABLES} of ${names.length} tables are not listed.`)
  const noSchema: string[] = [], horizon: string[] = []
  const seen = new Set<string>()
  for (const name of names.slice(0, MAX_TABLES)) {
    for (const t of ask('get_table_reach', { table: name }, `The reach of table ${name}`).tables as Array<Record<string, any>>) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      const key = String(t.qualified_name).toLowerCase(), at = located.get(t.id)
      api.push(`- table ${code(t.qualified_name)} declared at ${cite(t.path, at?.line)}`)
      for (const x of mapped.filter((m) => m.b.id === t.id)) api.push(`  - mapped by entity ${code(x.a.name)} at ${cite(x.r.path, x.r.line)}${tag(x.inferred)}`)
      const reader = (l: { qualified_name: string; path: string; line: number; call?: string }, how: string) => `  - ${how} by ${code(l.qualified_name)}${l.call ? ` (${l.call})` : ''} at ${cite(l.path, l.line)}`
      const lines = [
        ...orm.loads.filter((l) => l.table?.toLowerCase() === key).map((l) => ({ ...l, role: 'read' })),
        ...orm.raw_sql.filter((l) => l.tables.some((n) => n.toLowerCase() === key || n.toLowerCase() === String(t.name).toLowerCase())).map((l) => ({ ...l, call: l.op ?? undefined, role: l.op === 'select' ? 'read' : l.op ? 'written' : 'touched' })),
        ...orm.writes.filter((l) => l.table?.toLowerCase() === key).map((l) => ({ ...l, role: 'written' })),
      ].sort((x, y) => bySite(x, y) || cmp(x.role, y.role))
      for (const l of lines) api.push(reader(l, l.role))
      for (const r of t.reach as Array<{ id: string; kind: string; qualified_name: string; depth: number; basis: string }>) {
        const n = located.get(r.id)
        if (n) api.push(`  - reached by ${r.kind} ${code(n.name)} at ${cite(n.path, n.line)}, ${r.depth} ${r.depth === 1 ? 'hop' : 'hops'}${tag(r.basis === 'inferred')}`)
      }
      const s = t.schema as { dropped?: boolean; columns: Array<Record<string, any>>; indexes: Array<Record<string, any>>; foreign_keys: Array<Record<string, any>>; timeline: Array<{ path: string; line: number }> } | undefined
      if (s) {
        if (s.dropped) { const last = s.timeline.at(-1) ?? { path: t.path, line: at?.line }; api.push(`  - dropped by the last change in migration order, at ${cite(last.path, last.line)}`) }
        for (const c of s.columns) api.push(`  - column ${code(c.name)} ${code(c.type)}${c.nullable === false ? ' not null' : c.nullable ? ' null' : ''}${c.primary_key ? ' primary key' : ''} at ${cite(c.path, c.line)}`)
        for (const i of s.indexes) api.push(`  - ${i.unique ? 'unique ' : ''}index ${code(i.name)} on ${i.columns.map(code).join(', ')} at ${cite(i.path, i.line)}`)
        for (const f of s.foreign_keys) api.push(`  - foreign key ${f.columns.map(code).join(', ')} references ${code(f.ref_table)} at ${cite(f.path, f.line)}`)
      } else noSchema.push(t.qualified_name)
      if (t.horizon) horizon.push(t.qualified_name)
    }
  }
  if (api.length === tablesAt) limits.push('No table is in the snapshot.')
  if (noSchema.length) limits.push(`No DDL or migration in the snapshot declares the columns of ${noSchema.map(code).join(', ')}.`)
  if (horizon.length) limits.push(`The endpoints and jobs reaching ${horizon.map(code).join(', ')} are a lower bound: a search limit stopped the reach.`)
  limits.push('Reach counts only resolved calls; reads and writes are the ORM and raw SQL sites get_orm_loads parses, so SQL assembled at run time and other access paths are not listed.')

  const snapshot = at ?? { id: snap.id, commit: null, ref: null }
  const head = (title: string, intro: string) => [
    `# ${title}`, '',
    `Repository ${code(repo.name)}, snapshot ${code(snapshot.id)}, commit ${snapshot.commit ? code(snapshot.commit) : 'none (not a git repository)'}${snapshot.ref ? `, ref ${code(snapshot.ref)}` : ''}.`, '',
    `${intro} Rendered by \`proofmesh docs\` from the Proofmesh graph with no model; every bullet cites a file and line, and what the graph could not say is under Limits. The same snapshot renders the same text.`, '',
    'These files stay on this machine. They are not covered by the export allowlist and redaction (#596), which govern `proofmesh export` only; review them before they are shared.', '',
  ]
  const tail = (extra: string[]) => ['', '## Limits', '', ...[...extra].sort(cmp).map((l) => `- ${l}`), '']
  const shared = ['Everything here is as of the snapshot, not the working tree.', 'Unresolved calls, dynamic dispatch and code in languages without an adapter are not in the graph.']
  return {
    snapshot,
    files: {
      'architecture.md': [...head('Architecture', 'The areas of the code and what they depend on, the service identity, workloads, environment variables and business-rule candidates.'), ...arch, ...tail([...shared, ...archLimits])].join('\n'),
      'api.md': [...head('API', 'The endpoints and their handlers, message channels, and tables with their schema, readers and writers.'), ...api, ...tail([...shared, ...apiLimits])].join('\n'),
    },
  }
}
