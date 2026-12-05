// The type an object is known to be (#869, #875). A call on `this` (`detail.receiver` = this) runs on the caller's own object, and a call on another
// object says the class that object is (`detail.receiver_type`, its qualified name); a state of a walk (closed.ts) carries that type after the node, so a
// virtual call in a base class dispatches only to the overrides that type can run, not to those of its sibling classes.
import type Database from 'better-sqlite3'

/** The columns of an edge's assertion that say what its receiver is. */
export const RECEIVER_SQL = "json_extract(a.detail, '$.receiver') as receiver, json_extract(a.detail, '$.receiver_type') as receiver_type"
export type ReceiverDetail = { receiver?: string | null; receiver_type?: string | null }
/** The most receiver types one member is walked for; past it the member is walked for any receiver, so a base method many classes call does not multiply the walk. */
export const MAX_RECEIVERS = 8

export type ReceiverTypes = ReturnType<typeof receiverTypes>

/** Each class or struct by qualified name, null for a name two declare; read once a connection, as symbol has no index on the name and every walk asks (FR11112). */
const classes = new WeakMap<Database.Database, Map<string, string | null>>()
function classesNamed(db: Database.Database): Map<string, string | null> {
  let m = classes.get(db)
  if (!m) {
    m = new Map()
    for (const r of db.prepare("select id, qualified_name from symbol where kind in ('class', 'struct')").all() as Array<{ id: string; qualified_name: string }>) m.set(r.qualified_name, m.has(r.qualified_name) ? null : r.id)
    classes.set(db, m)
  }
  return m
}

/** The type that declares a member (by qualified name, in the member's file) and the types a type derives from, for what a receiver can run. */
export function receiverTypes(db: Database.Database) {
  // The type is looked up in the member's own file, which the file index serves; a partial type declared elsewhere is unknown, so nothing is pruned for it.
  // Prepared on first use: a graph without symbols (the traversal test oracle's tables) asks for nothing.
  const lazy = (sql: string) => { let st: Database.Statement | undefined; return { get: (...a: unknown[]) => (st ??= db.prepare(sql)).get(...a), all: (...a: unknown[]) => (st ??= db.prepare(sql)).all(...a) } }
  const typeOfMember = lazy("select t.id from symbol m join symbol t on t.file_id = m.file_id and t.qualified_name = substr(m.qualified_name, 1, length(m.qualified_name) - length(m.name) - 1) where m.id = ? and t.kind in ('class', 'struct', 'interface') limit 1")
  const bases = lazy("select dst as id from edge where src = ? and type in ('inherits', 'implements') and resolution = 'resolved'")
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
  // The class a call names, by qualified name; two classes of one name (in different projects) are not told apart, so neither is taken.
  const named = (name: string | null | undefined) => (name ? classesNamed(db).get(name) ?? undefined : undefined)
  /** Whether an object known to be `receiver` can run a member of `type`: the type is the receiver, a base of it, or derives from it; an unknown type can. */
  const compatible = (type: string | undefined | null, receiver: string) => !type || type === receiver || ancestors(receiver).has(type) || ancestors(type).has(receiver)
  /** The more derived of the two, which the object is then known to be. */
  const derived = (type: string | undefined, receiver: string) => (type && ancestors(type).has(receiver) ? type : receiver)
  return {
    typeOf,
    compatible,
    derived,
    /** The type of the object a call runs on in the callee, given the caller's own object type: a call on `this` keeps it, a call on a typed object names it. */
    after: (own: string | undefined, e: ReceiverDetail) => (e.receiver === 'this' ? own : named(e.receiver_type)),
    /**
     * The type of the object a caller runs on, when the code it calls runs on an object known to be `receiver` (a walk back from the callee); false when the call
     * cannot be that object's: it names another type, or its caller is a member such an object cannot run. A call on `this`, an override and an implementation
     * run on the callee's own object, so the caller's is its callee's; any other call says nothing of the caller's object.
     */
    before: (src: string, receiver: string | undefined, e: ReceiverDetail & { type?: string | null }): string | undefined | false => {
      if (!receiver) return undefined
      if (!compatible(named(e.receiver_type), receiver)) return false
      if (e.receiver !== 'this' && e.type !== 'implements' && e.type !== 'overrides') return undefined
      const own = typeOf(src)
      return compatible(own, receiver) ? derived(own, receiver) : false
    },
  }
}
