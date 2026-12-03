// Closed generic types on dispatch (#716, FR7770). An edge that lands on a member (or type) of a generic type may say in `detail.closed` which constructed
// types it names, joined by `|`: a call through `IRepo<City>`, the `implements` edge of a class that implements `IRepo<City>`. Two edges that meet at
// that member contradict each other only when both say so and no constructed type is in both; an edge that says nothing meets every other.

export const closedSql = (a = 'a') => `json_extract(${a}.detail, '$.closed')`

// A call that is not virtual (C# `base.X()`, #804) runs exactly the member it names, so it never reaches that member's overrides or implementations.
// The edge says so in `detail.non_virtual`. A walk forward from it is in the state NON_VIRTUAL, which meets no dispatch edge; a walk back from a member
// reached by dispatch leaves such a call out.
export const nonVirtualSql = (a = 'a') => `json_extract(${a}.detail, '$.non_virtual')`
export const NON_VIRTUAL = '!'
/** The constructed types a forward walk carries past an edge to its target. */
export const reachedClosed = (closed: string | null | undefined, nonVirtual: unknown): string | null | undefined => (nonVirtual ? NON_VIRTUAL : closed)

/** Whether two edges that meet at one member can be one dispatch; null, undefined and '' say nothing. */
export const meets = (x: string | null | undefined, y: string | null | undefined): boolean =>
  x !== NON_VIRTUAL && (!x || !y || x === y || ((x.includes('|') || y.includes('|')) && x.split('|').some((t) => y.split('|').includes(t))))

/** `meets` as a SQL condition on the assertion aliased `a`, with its parameters; empty when nothing is known, so such a query stays as it was. */
export function meetsSql(closed: string, a = 'a'): { sql: string; params: string[] } {
  const types = closed ? closed.split('|') : []
  return { sql: types.length ? ` and (${types.map(() => `instr(coalesce('|' || ${closedSql(a)} || '|', ?), ?) > 0`).join(' or ')})` : '', params: types.flatMap((t) => [`|${t}|`, `|${t}|`]) }
}

/**
 * A state of a walk: a node, with the constructed types it was reached through when they are known, and the type the object it runs on is known
 * to be when that is (receiver.ts, #875). A state with neither is the node's id.
 */
const RECEIVER = '\u0001'
export const stateOf = (id: string, closed?: string | null, receiver?: string | null) => `${id}${closed ? `\0${closed}` : ''}${receiver ? `${RECEIVER}${receiver}` : ''}`
export const idOf = (state: string) => state.split(/[\0\u0001]/, 1)[0]!
export const receiverOf = (state: string): string | undefined => { const i = state.indexOf(RECEIVER); return i < 0 ? undefined : state.slice(i + 1) }
export const withoutReceiver = (state: string) => { const i = state.indexOf(RECEIVER); return i < 0 ? state : state.slice(0, i) }
export const closedOf = (state: string) => { const s = withoutReceiver(state); return s.slice(idOf(s).length + 1) }

/** The constructed types each node of some states was reached through ('' when unknown), so one query over the ids serves every state. */
export function byId(states: Iterable<string>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const s of states) { const id = idOf(s), list = out.get(id); if (list) list.push(closedOf(s)); else out.set(id, [closedOf(s)]) }
  return out
}
