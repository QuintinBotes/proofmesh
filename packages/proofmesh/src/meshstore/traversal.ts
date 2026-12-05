import type Database from 'better-sqlite3'
import { byId, closedOf, closedSql, idOf, meets, nonVirtualSql, reachedClosed, receiverOf, stateOf, withoutReceiver } from './closed.js'
import { assertionKey, cmp, nodeKey } from './order.js'
import { MAX_RECEIVERS, RECEIVER_SQL, type ReceiverTypes, receiverTypes } from './receiver.js'

export type TraceOptions = {
  source: string
  target: string
  /** Further start and end nodes, such as the symbols a file declares: the search runs from all of `source` and `sources`, to any of `target` and `targets`. */
  sources?: string[]
  targets?: string[]
  types: string[]
  resolutions: string[]
  maxDepth: number
  maxRows: number
  deadline: number
  /** Where a node or assertion sits, so ties between paths break on location rather than id; the id itself when omitted. */
  rank?: (id: string) => string
}

export type Level = { depth: number; frontier: number; expanded_edges: number }
export type TraceResult = {
  paths: Array<{ nodes: string[]; assertions: string[] }>
  levels: Level[]
  stopped_by: null | 'max_depth' | 'max_rows' | 'timeout'
  horizon: Array<{ id: string; unexplored_edges: number }>
  expanded: string[]
  explored: Array<{ from: string; to: string; assertion_id: string; depth: number }>
  explored_truncated: boolean
}

/**
 * One hop. `closed` is what the edge says of the constructed types it names (closed.ts); `down` marks a hop that starts at the edge's target,
 * as dispatch from an interface member to its implementation does; `dispatch` an implements or overrides hop.
 */
export type Hop = { src: string; dst: string; assertion_id: string; closed?: string | null; down?: boolean; dispatch?: boolean; non_virtual?: boolean; receiver?: string | null; receiver_type?: string | null }

/** Minimal graph access, so the same search runs over SQLite and over the in-memory test oracle. */
export interface EdgeSource {
  outEdges(nodes: string[], types: string[], resolutions: string[]): Hop[]
  /** What the receiver of a call says of the member it runs on (receiver.ts); a source without it follows a call to every override, as before (#875). */
  receivers?: ReceiverTypes
}

/** Relationship types a path follows in both directions: a call to an interface or virtual member may dispatch to any implementation. */
export const DISPATCH_TYPES = ['implements', 'overrides'] as const
/** The columns of a hop after its ends, read from an edge and its assertion. */
export const HOP_SQL = `e.assertion_id, e.type, ${closedSql()} as closed, ${nonVirtualSql()} as non_virtual, ${RECEIVER_SQL} from edge e join assertion a on a.id = e.assertion_id`
export type HopRow = { src: string; dst: string; assertion_id: string; type: string; closed: string | null; non_virtual: string | null; receiver: string | null; receiver_type: string | null }
export const hop = ({ type, non_virtual, ...r }: HopRow, down: boolean): Hop => ({ ...r, down, non_virtual: !!non_virtual, dispatch: (DISPATCH_TYPES as readonly string[]).includes(type) })

/** What a node reached by dispatch from a constructed type is marked with: a path never climbs from there to another construction of the type. */
const DISPATCHED = '^'
/** What a member reached by climbing from an override or an implementation is marked with: a path goes up from there, not down to a sibling, unless a call dispatches to it. */
const CLIMBED = '<'
/** The state a hop leads to from a state of its source, or null when the hop contradicts the constructed type or the receiver the walk came through. */
function step(e: Hop, state: string, types?: ReceiverTypes): string | null {
  const closed = closedOf(state), receiver = receiverOf(state)
  // Climbing from an override, the object is still of the override's type.
  if (!e.down) return e.dispatch ? (closed === DISPATCHED ? null : stateOf(e.dst, CLIMBED, receiver ?? types?.typeOf(e.src))) : stateOf(e.dst, reachedClosed(e.closed, e.non_virtual), types?.after(receiver ?? types.typeOf(e.src), e))
  // A member reached by climbing from an override is not where a virtual call lands, so its other overrides are not reached from it (#810).
  if (closed === CLIMBED || (closed !== DISPATCHED && !meets(closed, e.closed))) return null
  // An object known to be a type runs only the overrides that type can, not those of its sibling classes (#875).
  if (receiver && types && !types.compatible(types.typeOf(e.dst), receiver)) return null
  return stateOf(e.dst, e.dispatch && closed ? DISPATCHED : '', receiver && types?.derived(types.typeOf(e.dst), receiver))
}

export class SqliteEdges implements EdgeSource {
  readonly receivers: ReceiverTypes
  /** `extra` adds edges the `edge` table does not hold, such as candidate calls, for the nodes of a level. */
  constructor(private readonly db: Database.Database, private readonly extra?: (nodes: string[]) => Array<{ src: string; dst: string; assertion_id: string }>) { this.receivers = receiverTypes(db) }
  outEdges(nodes: string[], types: string[], resolutions: string[]) {
    const out: Hop[] = []
    const tp = types.map(() => '?').join(','), rp = resolutions.map(() => '?').join(',')
    const dispatch = types.filter((t) => (DISPATCH_TYPES as readonly string[]).includes(t))
    for (let i = 0; i < nodes.length; i += 500) {
      const chunk = nodes.slice(i, i + 500), cp = chunk.map(() => '?').join(',')
      out.push(...(this.db.prepare(`select e.src, e.dst, ${HOP_SQL} where e.src in (${cp}) and e.type in (${tp}) and e.resolution in (${rp})`).all(...chunk, ...types, ...resolutions) as HopRow[]).map((r) => hop(r, false)))
      // The implementation reached from the member it implements or overrides: the edge read backwards.
      if (dispatch.length) out.push(...(this.db.prepare(`select e.dst as src, e.src as dst, ${HOP_SQL} where e.dst in (${cp}) and e.type in (${dispatch.map(() => '?').join(',')}) and e.resolution in (${rp})`).all(...chunk, ...dispatch, ...resolutions) as HopRow[]).map((r) => hop(r, true)))
    }
    if (this.extra) out.push(...this.extra(nodes))
    const n = (id: string) => nodeKey(this.db, id), a = (id: string) => assertionKey(this.db, id)
    return out.sort((x, y) => cmp(n(x.src), n(y.src)) || cmp(n(x.dst), n(y.dst)) || cmp(a(x.assertion_id), a(y.assertion_id)) || cmp(x.src, y.src) || cmp(x.dst, y.dst) || cmp(x.assertion_id, y.assertion_id))
  }
}

/** Level-synchronous breadth-first search for all shortest paths, with budgets checked between levels. */
export function trace(edges: EdgeSource, o: TraceOptions): TraceResult {
  const levels: Level[] = []
  const parents = new Map<string, Array<{ from: string; assertion: string }>>()
  const starts = [...new Set([o.source, ...(o.sources ?? [])])], goals = new Set([o.target, ...(o.targets ?? [])]), startSet = new Set(starts)
  const seen = new Set<string>(starts)
  const expanded: string[] = []
  const explored: TraceResult['explored'] = []
  let exploredTruncated = false
  let frontier = [...starts]
  let found = starts.some((n) => goals.has(n))
  let stopped: TraceResult['stopped_by'] = null
  let depth = 0
  const unexplored = new Map<string, number>()
  const receivers = new Map<string, number>()
  // The search runs over states (closed.ts), so a call through one construction of a generic type is not followed into another's implementations.
  const steps = () => {
    const at = new Map<string, string[]>(), out: Array<{ e: Hop; from: string; to: string }> = []
    for (const s of frontier) { const id = idOf(s), list = at.get(id); if (list) list.push(s); else at.set(id, [s]) }
    for (const e of edges.outEdges([...at.keys()], o.types, o.resolutions)) for (const from of at.get(e.src) ?? []) {
      const to = step(e, from, edges.receivers)
      if (to !== null) out.push({ e, from, to })
    }
    return out
  }
  let ends = found ? starts.filter((n) => goals.has(n)) : []
  while (!found && frontier.length) {
    if (depth >= o.maxDepth || Date.now() > o.deadline) {
      // A frontier node with nothing left to follow was searched to the end: it counts as expanded, and only the others are where a limit stopped the search.
      for (const e of new Set(steps().map((s) => s.e))) unexplored.set(e.src, (unexplored.get(e.src) ?? 0) + 1)
      frontier = [...byId(frontier).keys()]
      expanded.push(...frontier.filter((id) => !unexplored.has(id)))
      frontier = frontier.filter((id) => unexplored.has(id))
      if (frontier.length) stopped = depth >= o.maxDepth ? 'max_depth' : 'timeout'
      break
    }
    const out = steps(), nodes = [...byId(frontier).keys()]
    expanded.push(...nodes)
    depth++
    levels.push({ depth, frontier: nodes.length, expanded_edges: out.length })
    const next: string[] = []
    const discoveredNow = new Set<string>()
    // A node reached on an earlier level with no known construction has had every hop followed.
    const before = (state: string) => seen.has(state) && !discoveredNow.has(state)
    for (const { e, from, to: reached } of out) {
      // shortcut: past MAX_RECEIVERS receiver types a member is walked for any receiver, so a base method many classes call does not multiply the walk.
      const to = receiverOf(reached) && (receivers.get(e.dst) ?? 0) >= MAX_RECEIVERS ? withoutReceiver(reached) : reached
      if (before(to) || before(e.dst)) continue
      if (!discoveredNow.has(to)) { discoveredNow.add(to); next.push(to); seen.add(to); if (receiverOf(to)) receivers.set(e.dst, (receivers.get(e.dst) ?? 0) + 1) }
      if (explored.length < 500) explored.push({ from: e.src, to: e.dst, assertion_id: e.assertion_id, depth })
      else exploredTruncated = true
      const list = parents.get(to) ?? []
      list.push({ from, assertion: e.assertion_id })
      parents.set(to, list)
    }
    ends = next.filter((s) => goals.has(idOf(s)))
    if (ends.length) found = true
    frontier = next
  }
  const paths: TraceResult['paths'] = []
  if (found) {
    const build = (node: string, nodes: string[], assertions: string[]) => {
      if (paths.length > o.maxRows) return
      if (startSet.has(node)) { paths.push({ nodes: [node, ...nodes], assertions: [...assertions] }); return }
      for (const p of parents.get(node) ?? []) build(p.from, [idOf(node), ...nodes], [p.assertion, ...assertions])
    }
    for (const end of ends) build(end, [], [])
    const rank = o.rank ?? ((id: string) => id)
    const route = (p: TraceResult['paths'][number]) => `${p.nodes.map(rank).join('>')}|${p.assertions.map(rank).join('>')}`
    paths.sort((a, b) => cmp(route(a), route(b)) || cmp(a.nodes.join('>'), b.nodes.join('>')) || cmp(a.assertions.join('>'), b.assertions.join('>')))
    // A node reached for two receiver types by one chain of assertions is one path.
    paths.splice(0, paths.length, ...paths.filter((p, i) => !i || route(p) !== route(paths[i - 1]!) || p.nodes.join('>') !== paths[i - 1]!.nodes.join('>')))
    if (paths.length > o.maxRows) { paths.length = o.maxRows; stopped = 'max_rows' }
  }
  const horizon = stopped === 'max_depth' || stopped === 'timeout'
    ? [...frontier].sort((a, b) => cmp((o.rank ?? ((id: string) => id))(a), (o.rank ?? ((id: string) => id))(b)) || cmp(a, b)).map((id) => ({ id, unexplored_edges: unexplored.get(id)! }))
    : []
  return { paths, levels, stopped_by: stopped, horizon, expanded: [...new Set(expanded)], explored, explored_truncated: exploredTruncated }
}
