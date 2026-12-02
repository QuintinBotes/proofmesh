import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'

type Fk = { table: string; parent: string; from: string[]; to: string[] }
const q = (s: string) => `"${s}"`

/**
 * The checks of `validate` that a patched copy needs, from the rows written since the copy (#625). The copy holds a sealed snapshot's rows,
 * which passed every check when it was sealed, and `trackChanges` logged the key of each row written since, so a violation can only involve
 * a changed row: a changed child with no parent, a removed parent a child still names, a changed edge or assertion that no longer agrees with
 * its partner, a changed evidence row that ends past its object. Returns the failed check's name, undefined when all pass, and null when the
 * keys of a table the checks need are not logged, so the caller checks whole.
 */
export function patchedViolation(db: Database.Database, store: EvidenceStore): string | undefined | null {
  const tracked = new Set(db.prepare("select substr(name, 16) from temp.sqlite_master where type = 'trigger' and name like 'changed\\_insert\\_%' escape '\\'").pluck().all() as string[])
  if (!['evidence', 'assertion', 'edge'].every((t) => tracked.has(t))) return null
  const tables = db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like 'symbol\\_fts%' escape '\\'").pluck().all() as string[]
  const pk = (t: string) => (db.prepare(`pragma table_info(${q(t)})`).all() as Array<{ name: string; pk: number }>).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)
  /** The condition that `alias` is the row whose key `k.k` (a changed_key row) holds. */
  const at = (alias: string, cols: string[], from = 'k.k') => cols.map((c, i) => `${alias}.${q(c)} = json_extract(${from}, '$[${i}]')`).join(' and ')
  const fks: Fk[] = tables.flatMap((table) => {
    const groups = new Map<number, Fk>()
    for (const f of db.prepare(`pragma foreign_key_list(${q(table)})`).all() as Array<{ id: number; table: string; from: string; to: string | null }>) {
      const g = groups.get(f.id) ?? { table, parent: f.table, from: [], to: [] }
      g.from.push(f.from); g.to.push(f.to ?? '')
      groups.set(f.id, g)
    }
    return [...groups.values()]
  })
  for (const fk of fks) {
    const own = pk(fk.table), parentKey = pk(fk.parent)
    // A reference to anything but the parent's primary key, or to a table whose keys are not logged, is checked whole.
    if (!tracked.has(fk.table) || !tracked.has(fk.parent) || fk.to.join() !== parentKey.join()) {
      if ((db.pragma(`foreign_key_check(${q(fk.table)})`) as unknown[]).length) return 'foreign_key_check'
      continue
    }
    const match = fk.from.map((c, i) => `p.${q(parentKey[i]!)} = c.${q(c)}`).join(' and ')
    if (db.prepare(`select 1 from changed_key k join ${q(fk.table)} c on ${at('c', own)} where k.tbl = ? and ${fk.from.map((c) => `c.${q(c)} is not null`).join(' and ')} and not exists (select 1 from ${q(fk.parent)} p where ${match}) limit 1`).get(fk.table)) return `foreign_key_check: ${fk.table} row without ${fk.parent}`
    // The removed keys go in a keyed temporary table, so one pass over a child with no index on its reference finds a row naming any of them.
    const gone = db.prepare(`select k.k from changed_key k where k.tbl = ? and not exists (select 1 from ${q(fk.parent)} p where ${at('p', parentKey)})`).pluck().all(fk.parent) as string[]
    if (!gone.length) continue
    db.exec(`drop table if exists temp.patch_gone; create temp table patch_gone (${fk.from.map((_, i) => `k${i}`).join(', ')}, primary key (${fk.from.map((_, i) => `k${i}`).join(', ')})) without rowid`)
    const put = db.prepare(`insert or ignore into patch_gone values (${fk.from.map((_, i) => `json_extract(@k, '$[${i}]')`).join(', ')})`)
    for (const key of gone) put.run({ k: key })
    if (db.prepare(`select 1 from ${q(fk.table)} c join patch_gone g on ${fk.from.map((c, i) => `g.k${i} = c.${q(c)}`).join(' and ')} limit 1`).get()) return `foreign_key_check: ${fk.table} names a removed ${fk.parent}`
  }
  for (const ev of db.prepare(`select e.object_hash, max(e.end_byte) end_byte from changed_key k join evidence e on ${at('e', pk('evidence'))} where k.tbl = 'evidence' group by e.object_hash`).iterate() as Iterable<{ object_hash: string; end_byte: number }>) {
    const size = store.size(ev.object_hash)
    if (size === undefined || ev.end_byte > size) return `evidence object ${ev.object_hash} missing or too short`
  }
  // Every changed edge has an assertion that agrees with it, and every changed assertion has an edge exactly when it resolved.
  const badEdge = db.prepare(`select 1 from changed_key k join edge e on ${at('e', pk('edge'))} where k.tbl = 'edge' and not exists (select 1 from assertion a where a.id = e.assertion_id and a.source_id = e.src and a.target_id = e.dst and a.resolution = e.resolution and a.type = e.type) limit 1`).get()
  // A resolved assertion's edge is found by its whole key: a project's `contains` has one edge per file under one source and type (#740).
  const badAssertion = db.prepare(`select 1 from changed_key k join assertion a on ${at('a', pk('assertion'))} where k.tbl = 'assertion' and (a.resolution in ('resolved', 'resolved_external')) <>
    iif(a.target_id is null, exists (select 1 from edge e where e.src = a.source_id and e.type = a.type and e.assertion_id = a.id), exists (select 1 from edge e where e.src = a.source_id and e.type = a.type and e.dst = a.target_id and e.assertion_id = a.id)) limit 1`).get()
  return badEdge || badAssertion ? 'edge and assertion correspondence' : undefined
}
