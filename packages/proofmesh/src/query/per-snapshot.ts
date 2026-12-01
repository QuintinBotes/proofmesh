import fs from 'node:fs'
import type Database from 'better-sqlite3'

const KEPT = 8
const memo = new Map<string, Map<string, unknown>>()

/**
 * A value derived from a whole sealed snapshot, worked out once per process and shared by every call that opens it again (#705). A call opens the
 * snapshot afresh, so a value kept beside the handle is lost with it. The file is read only and never rewritten, so its path, size and modification
 * time name its content; a database with no file (in memory) is not cached. The value is shared: callers must not change it.
 */
export function perSnapshot<T>(db: Database.Database, what: string, compute: () => T): T {
  let key: string
  try { const st = fs.statSync(db.name); key = `${db.name}:${st.size}:${st.mtimeMs}` } catch { return compute() }
  let values = memo.get(key)
  if (values) memo.delete(key)
  else values = new Map()
  // Least recently used first: the oldest snapshot goes when more than KEPT are held.
  memo.set(key, values)
  if (memo.size > KEPT) memo.delete(memo.keys().next().value!)
  if (!values.has(what)) values.set(what, compute())
  return values.get(what) as T
}
