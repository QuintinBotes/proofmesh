import type Database from 'better-sqlite3'
import { closedOf, closedSql, idOf, meets, nonVirtualSql, receiverOf, stateOf, withoutReceiver } from '../meshstore/closed.js'
import { byKey, cmp, keyCols, nodeKey, primeNodeKeys, sortEdgeRows } from '../meshstore/order.js'
import { MAX_RECEIVERS, RECEIVER_SQL, receiverTypes } from '../meshstore/receiver.js'
import { type Basis, inferredSql } from './basis.js'
import { areaOf } from './galaxy.js'
import { candidatesTo, sitesNaming } from './inferred.js'

/** Relationship types along which a change travels from a symbol to the code that depends on it. */
export const IMPACT_TYPES = ['calls', 'inherits', 'implements', 'overrides', 'injects', 'registered_as', 'handles', 'dispatches_to', 'evaluates_flag', 'maps_to', 'exposes', 'consumes', 'reads_config', 'runs', 'calls_service', 'renders', 'uses_hook', 'provides_context', 'uses_context'] as const

export type Impact = {
  dependents: Array<{ id: string; kind: string; name: string; qualified_name: string; path: string; project: string | null; depth: number; basis: Basis; site?: { path: string; start_line: number } }>
  totals: { dependents: number; by_basis: Record<Basis, number>; by_depth: Record<string, number>; by_project: Array<{ name: string; count: number }>; by_area: Array<{ name: string; count: number }>; by_team: Array<{ name: string; count: number }> }
  stopped_by: 'max_depth' | 'node_budget' | null
  subject_members: number
  /** The assertion that first reached each node, whose site is a lean impact row's line (FR097); a peer reached through dispatch has none. */
  reached_by: Map<string, string>
  /** The candidate sites naming code the walk reached: those it could follow, and those it never does for their cap (FR202, FR209). */
  sites: { followable: number; capped: number }
  /** With directReferences, how many dependents were reached only by a reference edge at depth 1 (#989); absent when none. */
  referenced?: number
}

const NODE_BUDGET = 50000

/** The first line of an assertion's evidence: for an import, the statement. */
const siteOf = (db: Database.Database, assertion: string) => db.prepare('select f.path, e.start_line from assertion_evidence ae join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where ae.assertion_id = ? order by f.path, e.start_byte limit 1').get(assertion) as { path: string; start_line: number }
export const TYPE_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'type_alias'])

const memo = new Map<string, { membersOf: Map<string, string[]>; kindOf: Map<string, string> }>()
/** Members of every type, by the type's qualified name being the member's parent; computed once per open snapshot. */
export function structure(db: Database.Database, snapshotId: string) {
  const hit = memo.get(snapshotId)
  if (hit) return hit
  const rows = db.prepare("select id, kind, qualified_name from symbol where kind <> 'module'").all() as Array<{ id: string; kind: string; qualified_name: string }>
  const typeByName = new Map<string, string>()
  const kindOf = new Map<string, string>()
  for (const r of rows) { kindOf.set(r.id, r.kind); if (TYPE_KINDS.has(r.kind)) typeByName.set(r.qualified_name, r.id) }
  const membersOf = new Map<string, string[]>()
  for (const r of rows) {
    const cut = r.qualified_name.lastIndexOf('.')
    const owner = cut > 0 ? typeByName.get(r.qualified_name.slice(0, cut)) : undefined
    if (!owner || owner === r.id) continue
    const list = membersOf.get(owner)
    if (list) list.push(r.id)
    else membersOf.set(owner, [r.id])
  }
  const result = { membersOf, kindOf }
  memo.set(snapshotId, result)
  return result
}

const ownerMemo = new WeakMap<Database.Database, { projectOfFile: Map<string, string>; teamsOfProject: Map<string, string[]> }>()
/** The project of each file and the teams of each project: read once per open snapshot, as a walk per column of a table asked for them each time (#730). */
function ownership(db: Database.Database) {
  const hit = ownerMemo.get(db)
  if (hit) return hit
  const projectOfFile = new Map<string, string>()
  for (const r of db.prepare("select m.file_id, p.qualified_name from assertion a join symbol p on p.id = a.source_id join symbol m on m.id = a.target_id where a.type = 'contains' and p.kind = 'project'").all() as Array<{ file_id: string; qualified_name: string }>) if (!projectOfFile.has(r.file_id)) projectOfFile.set(r.file_id, r.qualified_name)
  const teamsOfProject = new Map<string, string[]>()
  for (const r of db.prepare("select p.qualified_name as project, t.qualified_name as team from assertion a join symbol p on p.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'owned_by' and p.kind = 'project'").all() as Array<{ project: string; team: string }>) teamsOfProject.set(r.project, [...(teamsOfProject.get(r.project) ?? []), r.team])
  const result = { projectOfFile, teamsOfProject }
  ownerMemo.set(db, result)
  return result
}

/** The resolved edges of the given types out of each id, in one query a chunk: a type of its own per select, so the index is searched on source and type, not source alone. */
export const upEdges = (db: Database.Database, ids: string[], types: readonly string[]): Array<{ src: string; dst: string; inferred: number; closed: string | null }> => {
  const marks = ids.map(() => '?').join(',')
  const sql = types.map((t) => `select e.src, e.dst, ${inferredSql()} as inferred, ${closedSql()} as closed from edge e join assertion a on a.id = e.assertion_id where e.src in (${marks}) and e.type = '${t}' and e.resolution = 'resolved'`).join(' union all ')
  return db.prepare(sql).all(...types.flatMap(() => ids)) as Array<{ src: string; dst: string; inferred: number; closed: string | null }>
}

/**
 * Potential impact of changing the subjects: everything that reaches them along resolved relationships of the given
 * types, breadth first and bounded. Grouped by project (from project containment), area, and owning team. With imports among
 * the types a file and its module symbol are one node (FR090, FR091), reported once as the file, with the import that reached it.
 */
export function analyzeImpact(db: Database.Database, snapshotId: string, subjects: string[], types: readonly string[], maxDepth: number, maxRows: number, keep: (d: Impact['dependents'][number]) => boolean = () => true, candidates = false, budget = NODE_BUDGET, directReferences = false): Impact {
  // A change reaches code through dispatch as well as direct references: a type through its members and the members of
  // the interfaces it implements, a member through the member it overrides or implements. Those peers share the reached node's depth.
  const { membersOf, kindOf } = structure(db, snapshotId)
  const files = types.includes('imports')
  // The type an object is known to be (receiver.ts, #875): a member reached upward from an override is called on an object of the override's type.
  const receivers = receiverTypes(db)
  type Up = { dst: string; inferred: number; closed: string | null }
  // What a node dispatches to, read for a whole level of callers in one query a chunk instead of one lookup per node reached; the walks share it.
  const upCache = { above: new Map<string, Up[]>(), overrides: new Map<string, Up[]>() }
  const preloadUp = (ids: Iterable<string>) => {
    const need = { above: [] as string[], overrides: [] as string[] }
    for (const id of new Set(ids)) { const k = TYPE_KINDS.has(kindOf.get(id) ?? '') ? 'above' : 'overrides'; if (!upCache[k].has(id)) need[k].push(id) }
    for (const k of ['above', 'overrides'] as const) {
      for (let i = 0; i < need[k].length; i += 500) {
        const chunk = need[k].slice(i, i + 500)
        for (const id of chunk) upCache[k].set(id, [])
        for (const r of upEdges(db, chunk, k === 'above' ? ['implements'] : ['implements', 'overrides'])) upCache[k].get(r.src)!.push(r)
      }
    }
  }
  const upOf = (id: string, k: 'above' | 'overrides'): Up[] => { if (!upCache[k].has(id)) preloadUp([id]); return upCache[k].get(id)! }
  /** One breadth-first walk; with observedOnly it follows no inferred edge, so what it reaches is reached by a chain of observed hops alone. */
  const walk = (observedOnly: boolean) => {
    let sawInferred = false
    // Members first reached upward through dispatch: their other implementers are siblings of the subject, not dependents of it.
    // A member the walk already reached (an interface member that is itself the subject) is not upward: its implementers are dependents.
    const upward = new Set<string>()
    const follow = (rows: Up[]) => rows.filter((r) => { if (r.inferred) sawInferred = true; return !(observedOnly && r.inferred) })
    const peers = (id: string, members = true, receiver?: string): string[] => {
      const out: string[] = []
      if (TYPE_KINDS.has(kindOf.get(id) ?? '')) {
        if (members) out.push(...(membersOf.get(id) ?? []))
        if (members) for (const { dst, closed } of follow(upOf(id, 'above'))) for (const m of membersOf.get(dst) ?? []) { if (!depthOf.has(m)) upward.add(m); out.push(stateOf(m, closed)) }
      } else for (const { dst, closed } of follow(upOf(id, 'overrides'))) { if (!depthOf.has(dst)) upward.add(dst); out.push(stateOf(dst, closed, receiver ? receivers.derived(receivers.typeOf(id), receiver) : receivers.typeOf(id))) }
      if (files) out.push(...(db.prepare("select id from symbol where file_id = ? and kind = 'module' union select file_id from symbol where id = ? and kind = 'module'").all(id, id) as Array<{ id: string }>).map((r) => r.id))
      return out
    }
    const depthOf = new Map<string, number>()
    // The walk runs over states (closed.ts): a member reached upward from an implementation of IRepo<City> is called by IRepo<City>'s callers only.
    const seen = new Set<string>()
    /** The assertion that first reached each node. */
    const via = new Map<string, string>()
    // A type that only names the reached node (a parameter of its primary constructor, or a constructor parameter the container injects, or an implementer of an interface, registered in the container or not, whose members that implement it have edges of their own, or an Angular component whose template calls or renders it) is a dependent on its own, not through every member (#718, #754, #790, #826, #951).
    const receiverCount = new Map<string, number>()
    const refOnly = new Set<string>()
    const reach = (from: string, depth: number, into: string[], assertion?: string, members = true) => {
      const id = idOf(from)
      // A node already reached at this depth by dispatch alone takes the edge's label, so overrides is not hidden by which came first.
      if (assertion && (!depthOf.has(id) || (depthOf.get(id) === depth && !via.has(id)))) via.set(id, assertion)
      const queue = [from]
      while (queue.length) {
        let state = queue.pop()!
        const n = idOf(state)
        // shortcut: past MAX_RECEIVERS receiver types a member is walked for any receiver, so a base method many classes call does not multiply the walk.
        if (receiverOf(state) && (receiverCount.get(n) ?? 0) >= MAX_RECEIVERS) state = withoutReceiver(state)
        if (seen.has(state) || seen.has(n)) continue
        seen.add(state)
        if (receiverOf(state)) receiverCount.set(n, (receiverCount.get(n) ?? 0) + 1)
        if (!depthOf.has(n)) depthOf.set(n, depth)
        into.push(state)
        queue.push(...peers(n, members || n !== id, receiverOf(state)))
      }
    }
    let frontier: string[] = []
    for (const id of subjects) reach(id, 0, frontier)
    const subjectSet = new Set(frontier.map(idOf))
    let stopped: Impact['stopped_by'] = null
    for (let depth = 1; frontier.length; depth++) {
      if (depth > maxDepth) { stopped = 'max_depth'; break }
      const next: string[] = []
      // Taken in the order of where the nodes sit, so which edge reaches a node first does not depend on ids.
      const at = new Map<string, string[]>()
      for (const s of frontier) { const id = idOf(s), list = at.get(id); if (list) list.push(s); else at.set(id, [s]) }
      primeNodeKeys(db, at.keys())
      const nodes = [...at.keys()].sort(byKey((n) => nodeKey(db, n)))
      for (let i = 0; i < nodes.length; i += 500) {
        const chunk = nodes.slice(i, i + 500)
        // An external subject is reached only through calls that resolved to it; nothing else points at an external.
        // Code that only references the subject or its members (a type, a property read; no call) is a dependent at depth 1 (#989), not followed further: a type's references are too many to walk to every depth.
        const levelTypes = directReferences && depth === 1 && !types.includes('references') ? [...types, 'references'] : types
        const rows = db.prepare(`select e.src, e.dst, e.type, e.assertion_id, ${inferredSql()} as inferred, ${closedSql()} as closed, ${nonVirtualSql()} as non_virtual, json_extract(a.detail, '$.rule') as rule, json_extract(a.detail, '$.use') as use, ${RECEIVER_SQL}${keyCols(db)} from edge e join assertion a on a.id = e.assertion_id where e.dst in (${chunk.map(() => '?').join(',')}) and e.type in (${levelTypes.map(() => '?').join(',')}) and e.resolution in ('resolved', 'resolved_external')`).all(...chunk, ...levelTypes) as Array<{ src: string; dst?: string; type?: string; assertion_id: string; inferred: number; closed?: string | null; non_virtual?: string | null; rule?: string | null; use?: string | null; receiver?: string | null; receiver_type?: string | null }>
        // A re-export (`export { x } from './y'`) is not a use (#1055): x cannot break the barrel, only the barrel's importers, which are dependents through their own edges.
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.type === 'references' && rows[i]!.use === 're_export') rows.splice(i, 1)
        // A candidate site names its callers through assertion_candidate; it is an edge only while following (FR202).
        if (candidates) rows.push(...candidatesTo(db, chunk, types).map((c) => ({ src: c.src, assertion_id: c.assertion_id, inferred: 1 })))
        // A call that is not virtual (`base.X()`) does not reach the members that override what it names, so it does not make its caller depend on a sibling reached upward.
        // Nor does a framework dispatch: it lands on a base member only for the one handler of its request that fills it, not a sibling's (FR11115).
        // The callers it makes of the nodes reached at its target: one for each state of the target the edge can reach. A call on an object of another type than the one the target was reached
        // through, or from a member such an object cannot run, adds none (#875); a call on `this` carries the type on to the caller.
        const callers = (r: (typeof rows)[number]): string[] => {
          if (!r.dst || (upward.has(r.dst) && (r.type === 'implements' || r.type === 'overrides' || r.type === 'dispatches_to' || !!r.non_virtual))) return r.dst ? [] : [r.src]
          return at.get(r.dst)!.filter((s) => meets(closedOf(s), r.closed)).flatMap((s) => {
            const before = receivers.before(r.src, receiverOf(s), r)
            return before === false ? [] : [stateOf(r.src, null, before)]
          })
        }
        const followed = (r: (typeof rows)[number]) => callers(r).length > 0
        // An edge from a caller reached on an earlier level adds nothing at this one; it can only show that an inferred edge was met, so it is not sorted.
        const fresh = rows.filter((r) => { if (!seen.has(r.src) || depthOf.get(r.src)! >= depth) return true; if (r.inferred && followed(r)) sawInferred = true; return false })
        preloadUp(fresh.map((r) => r.src).filter((id) => !seen.has(id)))
        sortEdgeRows(db, fresh)
        for (const r of fresh) {
          if (!followed(r)) continue
          if (r.inferred) sawInferred = true
          if (r.type === 'references' && levelTypes !== types && !(observedOnly && r.inferred)) for (const c of callers(r)) if (!depthOf.has(idOf(c))) refOnly.add(idOf(c))
          if (!(observedOnly && r.inferred)) for (const c of new Set(callers(r))) reach(c, depth, next, r.assertion_id, !['references', 'injects', 'implements', 'registered_as'].includes(r.type!) && r.rule !== 'angular_template')
          // Checked per row, so a hub with thousands of callers cannot overshoot the budget within one level (FR210).
          if (depthOf.size > budget) break
        }
        if (depthOf.size > budget) break
      }
      if (depthOf.size > budget) { stopped = 'node_budget'; break }
      frontier = next
    }
    return { depthOf, via, subjectSet, stopped, sawInferred, refOnly }
  }
  // Every node is reached by its shortest chain; one an all-observed chain also reaches is observed, at the depth of its shortest observed
  // chain (FR184). Only a walk that met an inferred edge can differ, so the second walk runs only then.
  const all = walk(false)
  const observed = all.sawInferred ? walk(true) : all
  const { subjectSet, stopped } = all
  const basisOf = (id: string): Basis => (observed.depthOf.has(id) ? 'observed' : 'inferred')
  const depthOf = new Map<string, number>([...all.depthOf, ...observed.depthOf])
  const via = new Map<string, string>([...all.via, ...observed.via])
  const ids = [...depthOf.keys()].filter((id) => depthOf.get(id)! > 0 && (id.startsWith('sym_') || id.startsWith('file_')))
  const info = new Map<string, { kind: string; name: string; qualified_name: string; path: string; file_id: string }>()
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500), cp = chunk.map(() => '?').join(',')
    for (const r of db.prepare(`select s.id, s.kind, s.name, s.qualified_name, f.path, s.file_id from symbol s join file f on f.id = s.file_id where s.id in (${cp})
      union all select id, 'file', path, path, path, id from file where id in (${cp})`).all(...chunk, ...chunk) as Array<{ id: string; kind: string; name: string; qualified_name: string; path: string; file_id: string }>) info.set(r.id, { ...r, name: r.kind === 'file' ? r.path.slice(r.path.lastIndexOf('/') + 1) : r.name })
  }
  // A module symbol whose file was reached is that file: reported once, as the file, at the site that reached either.
  for (const [id, s] of info) {
    if (s.kind !== 'module' || !info.has(s.file_id)) continue
    if (!via.has(s.file_id) && via.has(id)) via.set(s.file_id, via.get(id)!)
    info.delete(id)
  }
  // A file belongs to the projects that contain its module symbol; a project is owned by the teams it is owned_by.
  const { projectOfFile, teamsOfProject } = ownership(db)
  const count = (keys: string[]) => {
    const m = new Map<string, number>()
    for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1)
    return [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name, n]) => ({ name, count: n }))
  }
  const projectOf = (id: string) => projectOfFile.get(info.get(id)!.file_id) ?? null
  const found = ids.filter((id) => info.has(id)).filter((id) => { const s = info.get(id)!; return keep({ id, kind: s.kind, name: s.name, qualified_name: s.qualified_name, path: s.path, project: projectOf(id), depth: depthOf.get(id)!, basis: basisOf(id) }) })
  const projects = found.map((id) => projectOf(id) ?? '(no project)')
  const byDepth: Record<string, number> = {}
  for (const id of found) byDepth[String(depthOf.get(id))] = (byDepth[String(depthOf.get(id))] ?? 0) + 1
  const referenced = found.filter((id) => all.refOnly.has(id) && depthOf.get(id) === 1).length
  const ordered = found.sort((a, b) => depthOf.get(a)! - depthOf.get(b)! || cmp(info.get(a)!.qualified_name, info.get(b)!.qualified_name) || cmp(nodeKey(db, a), nodeKey(db, b)) || cmp(a, b))
  return {
    dependents: ordered.slice(0, maxRows).map((id) => { const s = info.get(id)!; return { id, kind: s.kind, name: s.name, qualified_name: s.qualified_name, path: s.path, project: projectOf(id), depth: depthOf.get(id)!, basis: basisOf(id), ...(s.kind === 'file' && via.has(id) ? { site: siteOf(db, via.get(id)!) } : {}) } }),
    totals: {
      dependents: found.length, by_basis: { observed: found.filter((id) => basisOf(id) === 'observed').length, inferred: found.filter((id) => basisOf(id) === 'inferred').length }, by_depth: byDepth, by_project: count(projects), by_area: count(found.map((id) => areaOf(info.get(id)!.path))),
      by_team: count(projects.flatMap((p) => teamsOfProject.get(p) ?? [])),
    },
    stopped_by: stopped,
    subject_members: [...subjectSet].filter((id) => !subjects.includes(id) && kindOf.has(id)).length,
    reached_by: via,
    ...(referenced ? { referenced } : {}),
    sites: sitesNaming(db, [...depthOf.keys()], types),
  }
}
