// Cycles among build modules that syntax-tier edges form (FR178). A name match can only cross into a module the source declares a
// dependency on, so a cycle means the declared dependencies already loop, or a rule bound across modules it should not have; either
// is worth a warning where the build tool itself forbids module cycles.
import path from 'node:path'
import type Database from 'better-sqlite3'

export type ModuleCycle = { ecosystem: string; modules: string[]; edges: Array<{ from: string; to: string; type: string; sites: number; path: string; line: number; assertion_id: string }> }

const FORBIDDEN: Array<[RegExp, string]> = [[/^pom\.xml$/, 'maven'], [/^(settings|build)\.gradle(\.kts)?$/, 'gradle'], [/^go\.mod$/, 'go modules'], [/^Cargo\.toml$/, 'cargo'], [/\.(cs|fs|vb)proj$/, '.net']]

/** A pair of modules a syntax-tier edge binds, by type: how many sites bind it and the lowest assertion of them. */
export type CyclePair = { src: string; dst: string; type: string; sites: number; assertion_id: string }

/**
 * Each syntax-tier edge that binds a source to a symbol or file, as a pair of modules, one row a site (an assertion with candidates binds each);
 * with `ids`, only those assertions'. Both sets are materialized first: with a snapshot's statistics the planner otherwise joined every module
 * to every module before looking for an edge, seconds on a few thousand files with no syntax-tier edge at all (#831).
 */
function bindings(db: Database.Database, ids?: string[]): Array<{ src: string; dst: string; type: string; id: string }> {
  // With `ids`, only the files those assertions bind are looked up among the modules, not every module of the snapshot (FR11700).
  return db.prepare(`
    with bound as materialized (
      select a.id, a.type, case a.source_kind when 'file' then a.source_id else (select file_id from symbol where id = a.source_id) end as src_file,
        case when a.resolution = 'resolved' then case a.target_kind when 'file' then a.target_id else (select file_id from symbol where id = a.target_id) end else (select file_id from symbol where id = c.symbol_id) end as dst_file
      from ${ids ? 'json_each(@ids) j cross join assertion a on a.id = j.value' : 'assertion a'} left join assertion_candidate c on c.assertion_id = a.id
      where a.origin = 'syntax' and a.type in ('calls', 'imports', 'inherits', 'implements') and a.resolution in ('resolved', 'candidate', 'ambiguous') and (a.resolution <> 'resolved' or a.target_kind in ('file', 'symbol'))
    ),
    owner as materialized (select s.file_id as file_id, e.src as project from ${ids ? '(select src_file as f from bound union select dst_file from bound) b cross join symbol s on s.file_id = b.f and s.kind = \'module\' cross join edge e on e.dst = s.id' : 'edge e join symbol s on s.id = e.dst and s.kind = \'module\''} join symbol p on p.id = e.src and p.kind = 'project' where e.type = 'contains')
    select so.project as src, d.project as dst, b.type as type, b.id as id
    from bound b join owner so on so.file_id = b.src_file join owner d on d.file_id = b.dst_file where so.project <> d.project`).all(ids ? { ids: JSON.stringify(ids) } : {}) as Array<{ src: string; dst: string; type: string; id: string }>
}

const pairKey = (p: { src: string; dst: string; type: string }) => `${p.src}\n${p.dst}\n${p.type}`
const byKey = (a: CyclePair, b: CyclePair) => (a.src < b.src ? -1 : a.src > b.src ? 1 : a.dst < b.dst ? -1 : a.dst > b.dst ? 1 : a.type < b.type ? -1 : a.type > b.type ? 1 : 0)

/** Every pair of modules the syntax tier binds, in module and type order. */
export function cyclePairs(db: Database.Database): CyclePair[] {
  return countPairs(bindings(db))
}

function countPairs(rows: Array<{ src: string; dst: string; type: string; id: string }>): CyclePair[] {
  const pairs = new Map<string, CyclePair>()
  for (const b of rows) {
    const p = pairs.get(pairKey(b))
    if (!p) pairs.set(pairKey(b), { src: b.src, dst: b.dst, type: b.type, sites: 1, assertion_id: b.id })
    else { p.sites++; if (b.id < p.assertion_id) p.assertion_id = b.id }
  }
  return [...pairs.values()].sort(byKey)
}

/**
 * The pairs a patch leaves, from those of the snapshot it copied (`was`): the bindings of the assertions it wrote or removed, as the copy held
 * them, taken away, and as they are now, added (#625). A pair whose lowest binding was taken away is counted again from the bindings of its
 * source module alone, not every module's (#1253). Undefined, for a whole recount, when the module a file the patch kept belongs to may have
 * changed (a project's `contains` edge, a module or project symbol, a symbol that moved file): a file it added or removed changes only its own.
 */
export function patchPairs(db: Database.Database, base: Database.Database, was: CyclePair[], changed: (table: string) => Array<{ was?: Record<string, unknown>; now?: Record<string, unknown> }> | undefined): CyclePair[] | undefined {
  const [assertions, candidates, symbols, edges] = ['assertion', 'assertion_candidate', 'symbol', 'edge'].map(changed)
  if (!assertions || !candidates || !symbols || !edges) return undefined
  // A file only one side holds was added or removed: every binding of it is an assertion the patch wrote or removed (#1253).
  const holds = [base, db].map((d) => d.prepare('select 1 from file where id = ?').pluck())
  const onlyIn = (side: 0 | 1, file: unknown) => !holds[1 - side]!.get(file)
  const fileOf = [base, db].map((d) => d.prepare('select file_id from symbol where id = ?').pluck())
  // Only a project's `contains` edge says which module a file belongs to, and only one added or removed changes it: one written again as it
  // was has the same ends (FR11700).
  const project = [base, db].map((d) => d.prepare("select 1 from symbol where id = ? and kind = 'project'").pluck())
  if (edges.some((r) => !(r.was && r.now) && ([[r.was, 0], [r.now, 1]] as const).some(([e, side]) => e?.type === 'contains' && project.some((p) => p.get(e.src)) && !onlyIn(side, fileOf[side]!.get(e.dst))))) return undefined
  // A symbol written again as it was (a Go file's module is) changes no owner.
  const owning = (s: Record<string, unknown> | undefined, side: 0 | 1) => (s?.kind === 'module' || s?.kind === 'project') && !onlyIn(side, s.file_id)
  if (symbols.some((r) => (r.was && r.now) ? r.was.file_id !== r.now.file_id || r.was.kind !== r.now.kind : owning(r.was, 0) || owning(r.now, 1))) return undefined
  const ids = [...new Set([...assertions.flatMap((r) => [r.was?.id, r.now?.id]), ...candidates.flatMap((r) => [r.was?.assertion_id, r.now?.assertion_id])].filter((x): x is string => typeof x === 'string'))]
  // A binding the patch rewrote as it was is neither taken away nor added.
  const delta = new Map<string, { b: { src: string; dst: string; type: string; id: string }; n: number }>()
  for (const [rows, n] of [[bindings(base, ids), -1], [bindings(db, ids), 1]] as const) {
    for (const b of rows) { const k = `${pairKey(b)}\n${b.id}`; const d = delta.get(k) ?? delta.set(k, { b, n: 0 }).get(k)!; d.n += n }
  }
  const pairs = new Map(was.map((p) => [pairKey(p), { ...p }]))
  const recount = new Set<string>()
  for (const { b, n } of delta.values()) {
    if (n >= 0) continue
    const p = pairs.get(pairKey(b))
    if (!p || p.sites + n < 0) return undefined
    if (p.assertion_id === b.id) recount.add(p.src)
    if ((p.sites += n) === 0) pairs.delete(pairKey(b))
  }
  for (const { b, n } of delta.values()) {
    if (n <= 0) continue
    const p = pairs.get(pairKey(b))
    if (!p) pairs.set(pairKey(b), { src: b.src, dst: b.dst, type: b.type, sites: n, assertion_id: b.id })
    else { p.sites += n; if (b.id < p.assertion_id) p.assertion_id = b.id }
  }
  if (recount.size) {
    // The syntax-tier assertions a module's files are the source of, which bind every pair it is the source of.
    const sourced = db.prepare(`select a.id from edge c join symbol m on m.id = c.dst and m.kind = 'module' join symbol s on s.file_id = m.file_id
        join assertion a on a.source_id = s.id where c.src = @p and c.type = 'contains' and a.origin = 'syntax' and a.source_kind <> 'file'
      union select a.id from edge c join symbol m on m.id = c.dst and m.kind = 'module' join assertion a on a.source_id = m.file_id
        where c.src = @p and c.type = 'contains' and a.origin = 'syntax' and a.source_kind = 'file'`).pluck()
    for (const src of recount) {
      for (const [k, p] of pairs) if (p.src === src) pairs.delete(k)
      for (const p of countPairs(bindings(db, sourced.all({ p: src }) as string[]).filter((b) => b.src === src))) pairs.set(pairKey(p), p)
    }
  }
  return [...pairs.values()].sort(byKey)
}

/** The cycles, and the pairs they were found in (none when fewer than two modules forbid cycles, and nothing was counted). `pairsOf` counts them, by default whole. */
export function moduleCycles(db: Database.Database, pairsOf: () => CyclePair[] = () => cyclePairs(db)): { cycles: ModuleCycle[]; pairs?: CyclePair[] } {
  const projects = new Map((db.prepare("select s.id, s.name, f.path from symbol s join file f on f.id = s.file_id where s.kind = 'project'").all() as Array<{ id: string; name: string; path: string }>)
    .flatMap((p) => { const eco = FORBIDDEN.find(([re]) => re.test(path.posix.basename(p.path)))?.[1]; return eco ? [[p.id, { name: p.name, eco }] as const] : [] }))
  if (projects.size < 2) return { cycles: [] }
  const pairs = pairsOf()
  const edges = pairs.filter((p) => projects.has(p.src) && projects.has(p.dst) && projects.get(p.src)!.eco === projects.get(p.dst)!.eco)
  // Strongly connected components of the module graph; any of more than one module is a cycle.
  const out = new Map<string, string[]>()
  for (const e of edges) out.set(e.src, [...(out.get(e.src) ?? []), e.dst])
  const index = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], on = new Set<string>(), components: string[][] = []
  let counter = 0
  const visit = (v: string) => {
    index.set(v, counter); low.set(v, counter++); stack.push(v); on.add(v)
    for (const w of out.get(v) ?? []) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)) }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!))
    }
    if (low.get(v) === index.get(v)) { const c: string[] = []; for (let w: string | undefined; w !== v;) { w = stack.pop()!; on.delete(w); c.push(w) } if (c.length > 1) components.push(c) }
  }
  for (const v of [...new Set(edges.map((e) => e.src))].sort()) if (!index.has(v)) visit(v)
  const site = db.prepare('select f.path as path, e.start_line as line from assertion_evidence ae join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where ae.assertion_id = ? order by e.start_byte limit 1')
  const cycles = components.map((c) => {
    const inside = new Set(c)
    return {
      ecosystem: projects.get(c[0]!)!.eco,
      modules: c.map((id) => projects.get(id)!.name).sort(),
      edges: edges.filter((e) => inside.has(e.src) && inside.has(e.dst)).map((e) => { const s = site.get(e.assertion_id) as { path: string; line: number }; return { from: projects.get(e.src)!.name, to: projects.get(e.dst)!.name, type: e.type, sites: e.sites, path: s.path, line: s.line, assertion_id: e.assertion_id } })
        .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : a.type < b.type ? -1 : 1)),
    }
  }).sort((a, b) => (a.modules.join() < b.modules.join() ? -1 : 1))
  return { cycles, pairs }
}
