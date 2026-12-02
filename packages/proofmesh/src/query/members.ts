import type Database from 'better-sqlite3'

export type Member = { id: string; name: string; qualified_name: string; file_id: string; start_byte: number; end_byte: number; start_line: number }
type Indexed = Member & { key: string; order: number }

// ASCII-only, as SQLite's `like` folds case, so the index answers what `qualified_name like 'Owner.%'` did.
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())
const sorted = new WeakMap<Database.Database, Indexed[]>()

/**
 * The properties and fields whose qualified name starts with `qualifiedName.`, in the order the symbol table holds them. One scan of the symbols
 * builds the index for an open snapshot (#730); each entity then reads its range, where a `like` per entity scanned every symbol.
 */
export function membersUnder(db: Database.Database, qualifiedName: string): Member[] {
  let rows = sorted.get(db)
  if (!rows) {
    rows = (db.prepare("select id, name, qualified_name, file_id, start_byte, end_byte, start_line from symbol where kind in ('property', 'field')").all() as Member[])
      .map((m, order) => ({ ...m, key: fold(m.qualified_name), order }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.order - b.order))
    sorted.set(db, rows)
  }
  const prefix = `${fold(qualifiedName)}.`
  let lo = 0, hi = rows.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid]!.key < prefix) lo = mid + 1; else hi = mid }
  const out: Indexed[] = []
  for (let i = lo; i < rows.length && rows[i]!.key.startsWith(prefix); i++) out.push(rows[i]!)
  return out.sort((a, b) => a.order - b.order).map(({ key, order, ...m }) => m)
}
