// N+1 and unbounded-query findings, static and observed (#613, FR4100 to FR4109). Static: a TypeORM load inside a loop, or a find with no take or limit, in code an endpoint
// reaches. Observed: five or more sequential spans of one statement under one parent span. One verdict per code site and kind: static_only, observed_only or both.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import type { Catalog } from '../meshstore/catalog.js'
import { closedSql, meets, nonVirtualSql } from '../meshstore/closed.js'
import { ormLoads, type OrmLoad } from './orm-loads.js'
import { queryObservations } from './query-observations.js'

export type PatternKind = 'n_plus_one' | 'unbounded_query'
export type PatternSite = {
  kind: PatternKind; verdict: 'static_only' | 'observed_only' | 'both'
  symbol_id: string; symbol_key: string; qualified_name: string; path: string; line: number
  /** Inferred: the loop and the bound are read from source by pattern, and the path from resolved calls. */
  static: { evidence: 'inferred'; call: string; entity: string; endpoint: string; hops: number } | null
  observed: { fingerprint: string; statement: string; runs: number; max_run: number; calls: number; sources: string[] } | null
}

const REACH = ['calls', 'exposes', 'runs', 'handles'], DISPATCH = ['implements', 'overrides']
const list = (types: string[]) => types.map((t) => `'${t}'`).join(',')

/** The nearest endpoint or job whose resolved calls reach `id`, by a breadth-first walk of callers, or null. A call through an interface counts as a call of its implementations. */
function endpointOf(db: Database.Database, id: string, maxDepth: number): { endpoint: string; hops: number } | null {
  const callers = db.prepare(`select e.src as id, s.kind, s.qualified_name, ${closedSql()} as closed, ${nonVirtualSql()} as non_virtual from edge e join assertion a on a.id = e.assertion_id join symbol s on s.id = e.src where e.dst = ? and e.resolution = 'resolved' and e.type in (${list(REACH)})`)
  const bases = db.prepare(`select e.dst as id, ${closedSql()} as closed from edge e join assertion a on a.id = e.assertion_id where e.src = ? and e.resolution = 'resolved' and e.type in (${list(DISPATCH)})`)
  const seen = new Set([id])
  for (let frontier = [id], hops = 0; frontier.length && hops < maxDepth; hops++) {
    const next: string[] = []
    for (const n of frontier) for (const t of [{ id: n, closed: null, dispatched: false }, ...(bases.all(n) as Array<{ id: string; closed: string | null }>).map((b) => ({ ...b, dispatched: true }))])
      for (const c of callers.all(t.id) as Array<{ id: string; kind: string; qualified_name: string; closed: string | null; non_virtual: string | null }>) {
        if (!meets(t.closed, c.closed) || (c.non_virtual && t.dispatched)) continue
        if (c.kind === 'endpoint' || c.kind === 'job') return { endpoint: c.qualified_name, hops: hops + 1 }
        if (!seen.has(c.id)) { seen.add(c.id); next.push(c.id) }
      }
    frontier = next
  }
  return null
}

export function queryPatterns(db: Database.Database, store: EvidenceStore, catalog: Catalog, repositoryId: string, o: { maxDepth: number; loads?: OrmLoad[] }): PatternSite[] {
  // Nothing to scan, and no scan, in a repository with no mapped entity and no imported repeat.
  const repeated = catalog.queryRows(repositoryId).some((r) => r.repeat_runs > 0)
  if (!o.loads && !repeated && !db.prepare("select 1 from edge where type = 'maps_to' and resolution = 'resolved' limit 1").get()) return []
  const loads = o.loads ?? ormLoads(db, store, {}).loads
  const keyOf = db.prepare('select stable_key from symbol where id = ?')
  const found = new Map<string, PatternSite>()
  const at = (kind: PatternKind, key: string) => found.get(`${kind}\0${key}`)
  for (const l of loads) {
    for (const kind of ['n_plus_one', 'unbounded_query'] as const) {
      if (!(kind === 'n_plus_one' ? l.in_loop : l.unbounded)) continue
      const reach = endpointOf(db, l.symbol_id, o.maxDepth)
      if (!reach) continue
      const key = (keyOf.get(l.symbol_id) as { stable_key: string }).stable_key
      if (at(kind, key)) continue
      found.set(`${kind}\0${key}`, { kind, verdict: 'static_only', symbol_id: l.symbol_id, symbol_key: key, qualified_name: l.qualified_name, path: l.path, line: l.line, static: { evidence: 'inferred', call: l.call, entity: l.entity, ...reach }, observed: null })
    }
  }
  for (const t of repeated ? queryObservations(db, store, catalog, repositoryId, { loads }).tables : []) {
    for (const q of t.queries) {
      if (!q.repeats || q.stale || !q.site?.symbol_id) continue
      const key = q.site.symbol_key!, seen = at('n_plus_one', key)
      const observed = { fingerprint: q.fingerprint, statement: q.statement, runs: q.repeats.runs, max_run: q.repeats.max_run, calls: q.calls, sources: [q.source] }
      if (!seen) found.set(`n_plus_one\0${key}`, { kind: 'n_plus_one', verdict: 'observed_only', symbol_id: q.site.symbol_id, symbol_key: key, qualified_name: q.site.qualified_name, path: q.site.path, line: q.site.line, static: null, observed })
      else if (!seen.observed) { seen.observed = observed; seen.verdict = 'both' }
      else if (observed.max_run > seen.observed.max_run) seen.observed = { ...observed, sources: [...new Set([...seen.observed.sources, ...observed.sources])] }
    }
  }
  return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)))
}

/** The finding get_findings lists for a site, shaped like an imported one. */
export function patternFinding(p: PatternSite) {
  const what = p.kind === 'n_plus_one' ? 'A query per item of a loop (N+1)' : 'A find with no take or limit'
  const seen = [...(p.static ? [`${p.static.call} on ${p.static.entity}, reached from ${p.static.endpoint}`] : []), ...(p.observed ? [`${p.observed.runs} run${p.observed.runs === 1 ? '' : 's'} of up to ${p.observed.max_run} sequential spans of one statement`] : [])]
  return {
    import: 'proofmesh', tool: 'proofmesh', rule: p.kind, level: 'warning', message: `${what} in ${p.qualified_name}: ${seen.join('; ')}.`, path: p.path, line: p.line as number | null, end_line: null, rank: null, precision: null,
    symbol: { id: p.symbol_id, kind: 'function', name: p.qualified_name.split(/[.:]/).pop()!, qualified_name: p.qualified_name }, stale: null,
    evidence: p.verdict === 'observed_only' ? 'observed' as const : 'inferred' as const, verdict: p.verdict, static: p.static, observed: p.observed,
  }
}
