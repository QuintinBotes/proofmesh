// Observed database queries against the static ORM facts (#583, FR2192 to FR2196). Per table: the imported queries with their counts and latency,
// each linked to a code site (named by a span, else matched by the shape of a TypeORM load) or left observed-only; and the static sites that
// query the table, each observed, stale or static-only. Observation is a window of what ran, never a statement that nothing else does.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import type { Catalog, QueryRow } from '../meshstore/catalog.js'
import { liveDuring, snapshotCommit, type Live } from '../observations/deploys.js'
import { findTables, type Table } from './table-reach.js'
import { ormLoads, type OrmLoad } from './orm-loads.js'

type Site = { symbol_id: string | null; symbol_key?: string; qualified_name: string; path: string; line: number }
export type QuerySite = Site & { evidence: 'span' | 'parent_span' | 'comment' | 'shape' }
export type ObservedQuery = {
  fingerprint: string; statement: string; op: string; tables: string[]; columns: string[]; selected: string[] | null; source: string; format: string; window: { from: string; to: string }
  calls: number; total_ms: number; mean_ms: number; min_ms: number | null; max_ms: number; p50_ms: number | null; p95_ms: number | null; p99_ms: number | null
  summary: string | null; procedure: string | null; tags: Record<string, string>; truncated: boolean
  stale: boolean; site?: QuerySite; candidates?: string[]
  /** Runs of five or more sequential spans of this statement under one parent span (#613); absent when none. */
  repeats?: { runs: number; max_run: number }
}
export type StaticSite = Site & { symbol_key: string; via: 'orm_load' | 'reference'; call?: string; status: 'observed' | 'stale' | 'static_only'; fingerprints: string[] }
type Current = { id: string; stable_key: string; qualified_name: string; path: string; line: number; hash: string | null }
type Load = { site: StaticSite; loaded: string[] }

const SYMBOL = 'select s.id, s.stable_key, s.qualified_name, f.path, s.start_line as line, f.content_hash as hash from symbol s join file f on f.id = s.file_id'

export function queryObservations(db: Database.Database, store: EvidenceStore, catalog: Catalog, repositoryId: string, o: { table?: string; loads?: OrmLoad[] }) {
  const rows = catalog.queryRows(repositoryId)
  const bySymbol = db.prepare(SYMBOL + ' where s.stable_key = ?'), byId = db.prepare(SYMBOL + ' where s.id = ?')
  const key = (id: string) => (byId.get(id) as Current | undefined)?.stable_key ?? ''
  const wanted = o.table?.toLowerCase().split('.').pop()
  const names = new Set(rows.flatMap((r) => r.tables))
  if (wanted) for (const t of findTables(db, o.table!, true)) names.add(t.name.toLowerCase())
  const loads = o.loads ?? ormLoads(db, store, {}).loads
  const accessors = db.prepare("select id, signature from symbol where kind = 'property' and signature like '%DbSet<%'").all() as Array<{ id: string; signature: string }>

  /** The code that queries a table: TypeORM loads of its mapped entities, and code that references the table or the DbSet of a mapped entity. */
  const sitesOf = (tables: Table[]): { sites: StaticSite[]; loads: Load[] } => {
    const ids = tables.flatMap((t) => t.symbols.map((s) => s.id))
    if (!ids.length) return { sites: [], loads: [] }
    const entities = db.prepare(`select distinct s.qualified_name, s.name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved' and e.dst in (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ qualified_name: string; name: string }>
    const mine = new Set(entities.map((e) => e.qualified_name)), entityNames = new Set(entities.map((e) => e.name))
    const out: StaticSite[] = [], found: Load[] = [], seen = new Set<string>()
    const add = (s: StaticSite) => { const k = `${s.symbol_id}:${s.line}`; if (!seen.has(k)) { seen.add(k); out.push(s) } }
    for (const l of loads.filter((x) => mine.has(x.entity))) {
      const site: StaticSite = { symbol_id: l.symbol_id, symbol_key: key(l.symbol_id), qualified_name: l.qualified_name, path: l.path, line: l.line, via: 'orm_load', call: l.call, status: 'static_only', fingerprints: [] }
      add(site); found.push({ site, loaded: l.loaded.map((c) => c.toLowerCase()) })
    }
    const targets = [...ids, ...accessors.filter((a) => entityNames.has(/I?DbSet<(?:[\w.]*\.)?(\w+)>/.exec(a.signature)?.[1] ?? '')).map((a) => a.id)]
    const refs = db.prepare(`select distinct src.id from assertion a join symbol src on src.id = a.source_id where a.type = 'references' and a.resolution = 'resolved' and src.kind in ('function', 'method') and a.target_id in (${targets.map(() => '?').join(',')})`).all(...targets) as Array<{ id: string }>
    for (const r of refs) {
      const c = byId.get(r.id) as Current
      add({ symbol_id: c.id, symbol_key: c.stable_key, qualified_name: c.qualified_name, path: c.path, line: c.line, via: 'reference', status: 'static_only', fingerprints: [] })
    }
    return { sites: out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)), loads: found }
  }

  const present = (r: QueryRow): ObservedQuery => {
    const current = r.site ? (bySymbol.get(r.site.stable_key) as Current | undefined) : undefined
    const stale = !!r.site && (r.site.repository_id !== repositoryId || !current || current.hash !== r.site.hash)
    return {
      fingerprint: r.fingerprint, statement: r.statement, op: r.op, tables: r.tables, columns: r.columns, selected: r.selected, source: r.source, format: r.format, window: { from: r.window_from, to: r.window_to },
      calls: r.calls, total_ms: r.total_ms, mean_ms: r.mean_ms, min_ms: r.min_ms, max_ms: r.max_ms, p50_ms: r.p50_ms, p95_ms: r.p95_ms, p99_ms: r.p99_ms, summary: r.summary, procedure: r.procedure, tags: r.tags, truncated: r.truncated, stale, ...(r.repeat_runs ? { repeats: { runs: r.repeat_runs, max_run: r.repeat_max } } : {}),
      ...(r.site ? { site: { symbol_id: current?.id ?? null, symbol_key: r.site.stable_key, qualified_name: current?.qualified_name ?? r.site.name, path: current?.path ?? r.site.path, line: current?.line ?? r.site.start_line, evidence: r.site_evidence ?? 'span' } } : {}),
    }
  }
  const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x))

  const tables = [...names].filter((n) => !wanted || n === wanted).sort().map((name) => {
    const symbols = findTables(db, name, true)
    const { sites, loads: shaped } = sitesOf(symbols)
    const linked: ObservedQuery[] = [], unlinked: ObservedQuery[] = []
    for (const r of rows.filter((x) => x.tables.includes(name))) {
      const q = present(r)
      if (q.site) { linked.push(q); continue }
      // No code attribute: a select that names exactly the columns of one TypeORM load is that load's query (inferred); several loads alike is ambiguous.
      const same = r.op === 'select' && r.selected ? shaped.filter((l) => sameSet(l.loaded, r.selected!)) : []
      const only = same.length === 1 ? same[0]!.site : undefined
      if (only) linked.push({ ...q, site: { symbol_id: only.symbol_id, symbol_key: only.symbol_key, qualified_name: only.qualified_name, path: only.path, line: only.line, evidence: 'shape' } })
      else unlinked.push(same.length > 1 ? { ...q, candidates: same.map((l) => l.site.qualified_name).sort() } : q)
    }
    for (const s of sites) {
      const mine = linked.filter((q) => q.site!.symbol_key === s.symbol_key)
      s.fingerprints = [...new Set(mine.map((q) => q.fingerprint))]
      s.status = mine.some((q) => !q.stale) ? 'observed' : mine.length ? 'stale' : 'static_only'
    }
    return { name, symbol_id: symbols[0]?.id ?? null, in_snapshot: symbols.length > 0, queries: linked, observed_only: unlinked, sites }
  })
  const windows = new Map(catalog.queryWindows(repositoryId).map((w) => [JSON.stringify([w.source, w.window_from, w.window_to]), w]))
  const events = catalog.deployments(repositoryId), commit = snapshotCommit(db)
  const imports = new Map<string, { source: string; format: string; window: { from: string; to: string }; deployed: Live; servers: string[]; dealloc: number | null; overflow: { calls: number; total_ms: number } | null; queries: number; imported_by: string; imported_at: string }>()
  for (const r of rows) {
    const k = JSON.stringify([r.source, r.window_from, r.window_to]), g = imports.get(k)
    if (g) g.queries++
    else imports.set(k, { source: r.source, format: r.format, window: { from: r.window_from, to: r.window_to }, deployed: liveDuring(events, { from: r.window_from, to: r.window_to }, commit), servers: windows.get(k)?.servers ?? [], dealloc: windows.get(k)?.dealloc ?? null, overflow: windows.get(k)?.overflow ?? null, queries: 1, imported_by: r.imported_by, imported_at: r.imported_at })
  }
  const noTable = wanted ? [] : rows.filter((r) => !r.tables.length).map(present)
  return { imports: [...imports.values()], tables, no_table: noTable }
}
