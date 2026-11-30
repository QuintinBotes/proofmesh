import type Database from 'better-sqlite3'
import { derivedId } from '../core/hash.js'
import type { Catalog } from '../meshstore/catalog.js'
import { runtimeCalls, type RuntimeCall } from '../observations/calls.js'
import type { Workspace } from './workspace.js'
import { hasRoles, isTestCode, isTestEntry, parseRoles, rolesSql } from './tests.js'
import { projectOf } from './completeness.js'

type Context = {
  repo: { id: string }
  db: Database.Database
  catalog: Catalog
  limits: { max_depth: number; timeout_ms: number }
  started: number
}
export function callGraph(ctx: Context, ws: Workspace | null) {
  const sides = new Map([[ctx.repo.id, ctx.db]])
  for (const w of ws?.header ?? []) for (const m of w.members) if (!sides.has(m.id)) sides.set(m.id, ws!.member(m.id, m.snapshot_id).db)
  const hops = new Map<string, RuntimeCall[]>()
  const incoming = new Map<string, Map<string, string>>(),
    outgoing = new Map<string, Map<string, string>>()
  for (const [repo, db] of sides) {
    for (const c of runtimeCalls(ctx.catalog, repo, db, undefined, (id) => sides.get(id))) {
      // Read a workspace pair once, from the caller's side.
      if (c.from.repository_id !== repo || c.stale || c.also_static) continue
      const id = derivedId('run', 24, c.from.repository_id, c.from.stable_key, c.to.repository_id, c.to.stable_key)
      if (!hops.has(id)) hops.set(id, [])
      hops.get(id)!.push(c)
      for (const [map, a, b] of [
        [outgoing, c.from.id, c.to.id],
        [incoming, c.to.id, c.from.id],
      ] as const) {
        if (!map.has(a)) map.set(a, new Map())
        map.get(a)!.set(b, id)
      }
    }
  }
  return { hops, incoming, outgoing }
}

/** Find the additional callers whose route to a subject includes a fresh runtime hop. A static-only reach is kept by the existing walkers. */
export function runtimeDependents(ctx: Context, ws: Workspace | null, roots: string[], types: string[], tests: boolean) {
  const graph = callGraph(ctx, ws)
  type State = { id: string; depth: number; previous?: State; hop?: string; relationship?: string; runtime: boolean }
  const states: State[] = roots.map((id) => ({ id, depth: 0, runtime: false }))
  const seen = new Set(states.map((s) => s.id + ':false'))
  const dbOf = (id: string) => ws?.sideOf(id)?.db ?? ctx.db
  type Info = {
    id: string
    kind: string
    name: string
    qualified_name: string
    path: string
    line: number
    key: string
    file_id: string
    roles: string | null
  }
  const info = (id: string) => {
    const db = dbOf(id)
    return db
      .prepare(
        `select s.id,s.kind,s.name,s.qualified_name,f.path,s.start_line as line,s.stable_key as key,s.file_id,${rolesSql(db)} as roles from symbol s join file f on f.id=s.file_id where s.id=?`,
      )
      .get(id) as Info | undefined
  }
  const rows = [],
    rootSet = new Set(roots)
  const status: { stopped: 'max_depth' | 'node_budget' | 'timeout' | null } = { stopped: null }
  for (let i = 0; graph.hops.size && i < states.length; i++) {
    const s = states[i]!,
      db = dbOf(s.id)
    if (Date.now() - ctx.started > ctx.limits.timeout_ms) {
      status.stopped = 'timeout'
      break
    }
    if (s.runtime && !rootSet.has(s.id)) {
      const n = info(s.id),
        side = ws?.sideOf(s.id)
      if (n) {
        const project = projectOf(db, n.file_id)
        const aware =
          tests && hasRoles(db) && db.prepare("select 1 from symbol where file_id=? and roles like '%test%' limit 1").get(n.file_id)
        if (!tests || (aware ? isTestEntry(parseRoles(n.roles)) : isTestCode(n.path, project, parseRoles(n.roles)))) {
          const chain = []
          for (let p: State | undefined = s; p; p = p.previous) {
            const z = info(p.id)
            if (z) chain.push({ name: z.qualified_name, key: z.key, path: z.path, line: z.line, ...(p.hop ? { runtime: true } : {}) })
          }
          rows.push({
            id: n.id,
            kind: n.kind,
            name: n.name,
            qualified_name: n.qualified_name,
            path: n.path,
            line: n.line,
            key: n.key,
            depth: s.depth,
            project,
            relationship: s.relationship!,
            runtime: true as const,
            chain,
            ...(side ? { repository: { id: side.id, name: side.name, commit: side.commit } } : {}),
          })
        }
      }
    }
    const next = (id: string, relationship: string, hop?: string) => {
      const runtime = s.runtime || !!hop,
        key = id + ':' + runtime
      if (seen.has(key)) return
      if (s.depth >= ctx.limits.max_depth) {
        status.stopped ??= 'max_depth'
        return
      }
      if (seen.size >= 50000) {
        status.stopped = 'node_budget'
        return
      }
      seen.add(key)
      states.push({ id, depth: s.depth + 1, runtime, previous: s, relationship, hop })
    }
    for (const [caller, hop] of graph.incoming.get(s.id) ?? []) next(caller, 'calls', hop)
    for (const r of db
      .prepare(
        `select distinct src, type from edge where dst=? and type in (${types.map(() => '?').join(',')}) and resolution='resolved' order by src,type`,
      )
      .all(s.id, ...types) as Array<{ src: string; type: string }>)
      next(r.src, r.type)
    if (status.stopped === 'node_budget') break
  }
  return { rows, stopped: status.stopped }
}
