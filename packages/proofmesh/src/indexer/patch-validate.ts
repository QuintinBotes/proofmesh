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
/** What the copy says of the rows a patch changed: the bytes the evidence rows of these ids were over, and the keys (as logged) of the symbols written again exactly as the copy held them. */
export type PatchedHints = { wasHashes: (ids: string[]) => string[]; same: () => string[] }

export function patchedViolation(db: Database.Database, store: EvidenceStore, hints?: PatchedHints): string | undefined | null {
  const wasHashes = hints?.wasHashes
  const tracked = new Set(db.prepare("select substr(name, 16) from temp.sqlite_master where type = 'trigger' and name like 'changed\\_insert\\_%' escape '\\'").pluck().all() as string[])
  if (!['evidence', 'assertion', 'edge'].every((t) => tracked.has(t))) return null
  // A row written again as the copy held it (a symbol a patch moved) names what it named there; a parent it names that the patch removed is
  // found below with the removed keys (FR11702).
  db.exec('drop table if exists temp.patch_same; create temp table patch_same (tbl text, k text, primary key (tbl, k)) without rowid')
  // One statement each: a row at a time, outside a transaction, each insert into a temporary table was a journal of its own (#1253).
  if (hints) db.prepare("insert or ignore into patch_same select 'symbol', value from json_each(?)").run(JSON.stringify(hints.same()))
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
  let goneHashes: string | undefined
  // A parent's removed keys are the same for each child that names it: they are read, and kept in a table, once per parent (#625).
  const goneOf = new Map<string, string[]>()
  for (const fk of fks) {
    const own = pk(fk.table), parentKey = pk(fk.parent)
    // A reference to anything but the parent's primary key, or to a table whose keys are not logged, is checked whole.
    if (!tracked.has(fk.table) || !tracked.has(fk.parent) || fk.to.join() !== parentKey.join()) {
      if ((db.pragma(`foreign_key_check(${q(fk.table)})`) as unknown[]).length) return 'foreign_key_check'
      continue
    }
    const match = fk.from.map((c, i) => `p.${q(parentKey[i]!)} = c.${q(c)}`).join(' and ')
    if (db.prepare(`select 1 from changed_key k join ${q(fk.table)} c on ${at('c', own)} where k.tbl = ? and ${fk.from.map((c) => `c.${q(c)} is not null`).join(' and ')} and not exists (select 1 from ${q(fk.parent)} p where ${match}) and not exists (select 1 from patch_same s where s.tbl = k.tbl and s.k = k.k) limit 1`).get(fk.table)) return `foreign_key_check: ${fk.table} row without ${fk.parent}`
    // The removed keys go in a keyed temporary table, so one pass over a child with no index on its reference finds a row naming any of them.
    const gone = goneOf.get(fk.parent) ?? db.prepare(`select k.k from changed_key k where k.tbl = ? and not exists (select 1 from ${q(fk.parent)} p where ${at('p', parentKey)})`).pluck().all(fk.parent) as string[]
    const table = `temp.${q(`patch_gone_${fk.parent}`)}`
    if (!goneOf.has(fk.parent) && gone.length) {
      const cols = parentKey.map((_, i) => `k${i}`).join(', ')
      db.exec(`drop table if exists ${table}; create table ${table} (${cols}, primary key (${cols})) without rowid`)
      db.prepare(`insert or ignore into ${table} select ${parentKey.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')} from json_each(?)`).run(`[${gone.join(',')}]`)
      // With its size known, the planner looks each removed key up in a child's index on its reference rather than reading every child row.
      db.exec(`analyze ${table}`)
    }
    goneOf.set(fk.parent, gone)
    if (!gone.length) continue
    // A row with a file cites evidence over its own file's bytes, and a row the patch kept cites what it cited in the copy, so with the bytes the
    // removed evidence rows were over (`wasHashes`), only the rows of the files that have those bytes now can name one (FR11702).
    const files = fk.parent === 'evidence' && wasHashes && (db.prepare(`pragma table_info(${q(fk.table)})`).all() as Array<{ name: string }>).some((c) => c.name === 'file_id')
      ? (goneHashes ??= JSON.stringify(wasHashes(gone.map((k) => (JSON.parse(k) as string[])[0]!)))) : undefined
    const from = files ? `(select id from file where content_hash in (select value from json_each(@files))) f cross join ${q(fk.table)} c on c.file_id = f.id` : `${q(fk.table)} c`
    if (db.prepare(`select 1 from ${from} join ${table} g on ${fk.from.map((c, i) => `g.k${i} = c.${q(c)}`).join(' and ')} limit 1`).get(files ? { files } : {})) return `foreign_key_check: ${fk.table} names a removed ${fk.parent}`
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

/**
 * rowLinkCheck for a patched copy (FR11702): the full-text index still holds a row per symbol, and no assertion the patch wrote, and none that
 * names a symbol, file or external symbol the patch removed, names one the snapshot lacks. Any other assertion is the copy's, and named only
 * rows the copy held and the patch kept. Null when the keys of a table it needs are not logged, so the caller checks whole.
 */
export function patchedRowLinks(db: Database.Database): string | undefined | null {
  const tracked = new Set(db.prepare("select substr(name, 16) from temp.sqlite_master where type = 'trigger' and name like 'changed\\_insert\\_%' escape '\\'").pluck().all() as string[])
  if (!['assertion', 'symbol', 'file', 'external_symbol'].every((t) => tracked.has(t))) return null
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n
  if (one('select count(*) n from symbol') !== one('select count(*) n from symbol_fts')) return 'full-text index size'
  db.exec(`drop table if exists temp.patch_links; create temp table patch_links (id text primary key) without rowid;
    insert or ignore into patch_links select json_extract(k, '$[0]') from changed_key where tbl = 'assertion';
    create temp table patch_links_gone (id text primary key) without rowid;
    insert or ignore into patch_links_gone select json_extract(k.k, '$[0]') from changed_key k where (k.tbl = 'symbol' and not exists (select 1 from symbol s where s.id = json_extract(k.k, '$[0]')))
      or (k.tbl = 'file' and not exists (select 1 from file f where f.id = json_extract(k.k, '$[0]'))) or (k.tbl = 'external_symbol' and not exists (select 1 from external_symbol x where x.id = json_extract(k.k, '$[0]')));
    insert or ignore into patch_links select a.id from patch_links_gone g cross join assertion a on a.source_id = g.id;
    insert or ignore into patch_links select a.id from patch_links_gone g cross join assertion a on a.target_id = g.id;
    drop table patch_links_gone`)
  const dangling = one(`select count(*) n from patch_links l cross join assertion a on a.id = l.id where
    (a.source_kind = 'symbol' and not exists (select 1 from symbol s where s.id = a.source_id)) or (a.source_kind = 'file' and not exists (select 1 from file f where f.id = a.source_id))
    or (a.target_kind = 'symbol' and not exists (select 1 from symbol s where s.id = a.target_id)) or (a.target_kind = 'file' and not exists (select 1 from file f where f.id = a.target_id))
    or (a.target_kind = 'external' and not exists (select 1 from external_symbol x where x.id = a.target_id))`)
  db.exec('drop table patch_links')
  return dangling ? 'assertion references' : undefined
}
