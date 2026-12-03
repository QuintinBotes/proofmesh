import type Database from 'better-sqlite3'
import { closedOf, closedSql, idOf, meets, nonVirtualSql, reachedClosed, stateOf } from '../meshstore/closed.js'

export type StaticRead = { entity: string; property: string; symbol_id: string; read_by: string[]; depth: number }
export type StaticReads = { reads: StaticRead[]; methods: number; unresolved_calls: number; stopped_by: 'max_depth' | 'max_rows' | null; not_visited: number; /** Hops from the start to each function reached, for callers that match other sites against the reach (#612). */ depthOf: Map<string, number> }

/** Edges followed forward from an endpoint: to its action, the calls it makes, the handlers it dispatches to, the code a job runs. */
const FORWARD = ['exposes', 'calls', 'dispatches_to', 'runs'] as const
const CHUNK = 500

const chunks = <T>(xs: T[]): T[][] => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK))

/** The code reached from the given symbols over resolved calls, dispatch, endpoint actions and job classes, with each one's hop count. */
export function forwardReach(db: Database.Database, from: string[], maxDepth: number, maxNodes: number): { depthOf: Map<string, number>; stopped: StaticReads['stopped_by']; notVisited: number } {
  const depthOf = new Map<string, number>(from.map((id) => [id, 0]))
  let frontier = [...from], stopped: StaticReads['stopped_by'] = null, notVisited = 0
  const forward = db.prepare(`select e.dst as id, ${closedSql()} as closed, ${nonVirtualSql()} as non_virtual, json_extract(a.detail, '$.receiver') as receiver from edge e join assertion a on a.id = e.assertion_id where e.src = ? and e.type in (${FORWARD.map(() => '?').join(',')}) and e.resolution = 'resolved'`)
  // A call to an interface or virtual member may dispatch to any implementation of it.
  const down = db.prepare(`select e.src as id, ${closedSql()} as closed from edge e join assertion a on a.id = e.assertion_id where e.dst = ? and e.type in ('implements', 'overrides') and e.resolution = 'resolved'`)
  type Next = { id: string; closed: string | null; non_virtual?: string | null; receiver?: string | null }
  // A call on `this` runs on the caller's own object (#869): a state also carries the type that object is known to be, after RECEIVER, so a
  // virtual call on `this` in a base class dispatches only to the overrides that type can run, not to those of its sibling classes.
  const types = receiverTypes(db)
  const receivers = new Map<string, number>()
  // Over states (closed.ts): a member called through one construction of a generic type runs that construction's implementations.
  const seen = new Set<string>(from)
  const step = (state: string) => {
    const { base, receiver } = splitReceiver(state)
    const id = idOf(base), closed = closedOf(base), own = receiver ?? types.typeOf(id)
    return [
      ...(forward.all(id, ...FORWARD) as Next[]).map((r) => withReceiver(stateOf(r.id, reachedClosed(r.closed, r.non_virtual)), r.receiver === 'this' ? own : undefined)),
      ...(down.all(id) as Next[]).filter((r) => meets(closed, r.closed) && (!receiver || types.compatible(types.typeOf(r.id), receiver))).map((r) => withReceiver(r.id, receiver && types.derived(types.typeOf(r.id), receiver))),
    ]
  }
  const nodeOf = (state: string) => idOf(splitReceiver(state).base)
  for (let depth = 1; frontier.length; depth++) {
    // The symbols one hop past the cut: the least the cut left out, since what lies beyond them is not walked.
    if (depth > maxDepth) { stopped = 'max_depth'; notVisited = new Set(frontier.flatMap((s) => step(s).map(nodeOf)).filter((id) => !depthOf.has(id))).size; break }
    const next: string[] = []
    for (const id of frontier) {
      for (let state of step(id)) {
        const to = nodeOf(state)
        // shortcut: past 8 receiver types a member is walked for any receiver, so a base method many entities call does not multiply the walk; raise it if answers need it.
        if (splitReceiver(state).receiver && (receivers.get(to) ?? 0) >= 8) state = splitReceiver(state).base
        if (seen.has(state) || seen.has(to)) continue
        if (!depthOf.has(to) && depthOf.size >= maxNodes) { stopped = 'max_rows'; break }
        seen.add(state)
        if (splitReceiver(state).receiver) receivers.set(to, (receivers.get(to) ?? 0) + 1)
        if (!depthOf.has(to)) depthOf.set(to, depth)
        next.push(state)
      }
    }
    frontier = next
  }
  return { depthOf, stopped, notVisited }
}

const RECEIVER = '\u0001'
const splitReceiver = (state: string): { base: string; receiver?: string } => { const i = state.indexOf(RECEIVER); return i < 0 ? { base: state } : { base: state.slice(0, i), receiver: state.slice(i + 1) } }
const withReceiver = (base: string, receiver: string | undefined) => (receiver ? `${base}${RECEIVER}${receiver}` : base)

/** The type that declares a member (by qualified name, in the member's file) and the types a type derives from, for what a receiver can run. */
function receiverTypes(db: Database.Database) {
  // The type is looked up in the member's own file, which the file index serves; a partial type declared elsewhere is unknown, so nothing is pruned for it.
  const typeOfMember = db.prepare("select t.id from symbol m join symbol t on t.file_id = m.file_id and t.qualified_name = substr(m.qualified_name, 1, length(m.qualified_name) - length(m.name) - 1) where m.id = ? and t.kind in ('class', 'struct', 'interface') limit 1")
  const bases = db.prepare("select dst as id from edge where src = ? and type in ('inherits', 'implements') and resolution = 'resolved'")
  const typeCache = new Map<string, string | undefined>(), ancestorCache = new Map<string, Set<string>>()
  const typeOf = (member: string) => {
    if (!typeCache.has(member)) typeCache.set(member, (typeOfMember.get(member) as { id: string } | undefined)?.id)
    return typeCache.get(member)
  }
  const ancestors = (type: string): Set<string> => {
    const known = ancestorCache.get(type)
    if (known) return known
    const out = new Set<string>()
    ancestorCache.set(type, out)
    for (let frontier = [type]; frontier.length;) frontier = frontier.flatMap((t) => (bases.all(t) as Array<{ id: string }>).map((r) => r.id).filter((b) => !out.has(b) && !!out.add(b)))
    return out
  }
  return {
    typeOf,
    /** Whether an object known to be `receiver` can run a member of `type`: the type is the receiver, a base of it, or derives from it; an unknown type can. */
    compatible: (type: string | undefined, receiver: string) => !type || type === receiver || ancestors(receiver).has(type) || ancestors(type).has(receiver),
    /** The more derived of the two, which the object is then known to be. */
    derived: (type: string | undefined, receiver: string) => (type && ancestors(type).has(receiver) ? type : receiver),
  }
}

/**
 * Entity properties read along resolved paths from the given symbols (A9, static reach, not load): breadth first over calls and
 * dispatch, then every `references` read from the code reached to a property or field of a mapped entity, its subtypes or its base
 * types. An upper bound on what executed branches read, blind past unresolved calls (counted) and to reads by reflection or
 * serialization. Reads in EF model configuration are left out.
 */
/** What every static-reads question in one snapshot shares: the entity types and the EF model configuration members. Compute once, pass to each call. */
export type ReadsModel = { entities: Set<string>; config: Set<string> }
export const readsModel = (db: Database.Database): ReadsModel => ({ entities: entityTypes(db), config: modelConfiguration(db) })

export function staticPropertyReads(db: Database.Database, from: string[], maxDepth: number, maxNodes: number, model: ReadsModel = readsModel(db)): StaticReads {
  const { depthOf, stopped, notVisited } = forwardReach(db, from, maxDepth, maxNodes)
  const reached = [...depthOf.keys()]
  const { entities, config } = model
  const reads = new Map<string, StaticRead>()
  for (const part of chunks(reached)) {
    const rows = db.prepare(`select a.source_id, a.detail, p.id as property_id, p.name, p.qualified_name, src.qualified_name as reader from assertion a join symbol p on p.id = a.target_id join symbol src on src.id = a.source_id
      where a.type = 'references' and a.resolution = 'resolved' and p.kind in ('property', 'field') and a.source_id in (${part.map(() => '?').join(',')})`).all(...part) as Array<{ source_id: string; detail: string | null; property_id: string; name: string; qualified_name: string; reader: string }>
    for (const r of rows) {
      const uses = ((r.detail ? (JSON.parse(r.detail) as { use?: string }).use : undefined) ?? 'read').split(',')
      const declaring = r.qualified_name.slice(0, r.qualified_name.length - r.name.length - 1)
      if (!uses.some((u) => u === 'read' || u === 'read_write') || !entities.has(declaring) || config.has(r.source_id)) continue
      const seen = reads.get(r.property_id)
      const depth = depthOf.get(r.source_id)!
      if (!seen) reads.set(r.property_id, { entity: declaring, property: r.name, symbol_id: r.property_id, read_by: [r.reader], depth })
      else {
        if (!seen.read_by.includes(r.reader) && seen.read_by.length < 5) seen.read_by.push(r.reader)
        seen.depth = Math.min(seen.depth, depth)
      }
    }
  }
  let unresolved = 0
  for (const part of chunks(reached)) unresolved += (db.prepare(`select count(*) as n from assertion where type = 'calls' and resolution in ('unresolved', 'candidate', 'ambiguous') and source_id in (${part.map(() => '?').join(',')})`).get(...part) as { n: number }).n
  return {
    reads: [...reads.values()].sort((a, b) => (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : a.property < b.property ? -1 : 1)),
    methods: reached.length - from.length, unresolved_calls: unresolved, stopped_by: stopped, not_visited: notVisited, depthOf,
  }
}

/** Qualified names of mapped entities, the types deriving from them, and their base types: a property declared on any of them is an entity property. */
function entityTypes(db: Database.Database): Set<string> {
  const ids = new Set((db.prepare("select src as id from edge where type = 'maps_to' and resolution = 'resolved'").all() as Array<{ id: string }>).map((r) => r.id))
  for (const dir of [['dst', 'src'], ['src', 'dst']] as const) {
    let frontier = [...ids]
    while (frontier.length) {
      const next: string[] = []
      for (const part of chunks(frontier)) for (const r of db.prepare(`select ${dir[1]} as id from edge where type = 'inherits' and resolution = 'resolved' and ${dir[0]} in (${part.map(() => '?').join(',')})`).all(...part) as Array<{ id: string }>) if (!ids.has(r.id)) { ids.add(r.id); next.push(r.id) }
      frontier = next
    }
  }
  const names = new Set<string>()
  for (const part of chunks([...ids])) for (const r of db.prepare(`select qualified_name from symbol where id in (${part.map(() => '?').join(',')})`).all(...part) as Array<{ qualified_name: string }>) names.add(r.qualified_name)
  return names
}

/** Members of EF model configuration: OnModelCreating, and the members of types that configure an entity type. */
function modelConfiguration(db: Database.Database): Set<string> {
  const ids = new Set((db.prepare("select id from symbol where name = 'OnModelCreating'").all() as Array<{ id: string }>).map((r) => r.id))
  const types = db.prepare(`select distinct t.qualified_name, t.file_id from assertion a join external_symbol x on x.id = a.target_id join symbol t on t.id = a.source_id
    where a.type in ('inherits', 'implements') and a.resolution = 'resolved_external' and x.name like '%EntityTypeConfiguration%'`).all() as Array<{ qualified_name: string; file_id: string }>
  const members = db.prepare("select id from symbol where file_id = ? and qualified_name like ? escape '\\'")
  for (const t of types) for (const m of members.all(t.file_id, `${t.qualified_name.replace(/[\\%_]/g, (c) => `\\${c}`)}.%`) as Array<{ id: string }>) ids.add(m.id)
  return ids
}
