// The whole-file checks of a snapshot's validation that read every row (#624): the page structure and CHECK constraints, and the links between tables.
// They are plain functions of a connection, so a worker thread runs them beside the stages that follow (see validate-worker.ts) and a caller
// without the worker runs them in place.
import type Database from 'better-sqlite3'

const one = (db: Database.Database, sql: string) => (db.prepare(sql).get() as { n: number }).n

/**
 * The file's page structure and every row's CHECK constraints; the indexes were built by this process a moment ago, so integrity_check's
 * second read of every index against its table (about 0.4 s a snapshot) is left out. Returns the failure, undefined when it passes.
 * A connection opened read-only does not evaluate CHECK constraints in quick_check (measured on SQLite 3.53), so `db` must be writable and must not ignore them.
 */
export function pageCheck(db: Database.Database): string | undefined {
  db.pragma('ignore_check_constraints = OFF')
  const integrity = db.pragma('quick_check') as Array<{ quick_check: string }>
  return integrity[0]?.quick_check !== 'ok' ? `quick_check: ${integrity[0]?.quick_check}` : undefined
}

/** Foreign keys, edge and assertion correspondence, the full-text index and the references of every assertion; the first failure, undefined when all pass. */
export function linkCheck(db: Database.Database): string | undefined {
  if ((db.pragma('foreign_key_check') as unknown[]).length) return 'foreign_key_check'
  const edges = one(db, 'select count(*) n from edge')
  const resolvedAssertions = one(db, "select count(*) n from assertion where resolution in ('resolved','resolved_external')")
  const matched = one(db, 'select count(*) n from edge e join assertion a on a.id = e.assertion_id and a.source_id = e.src and a.target_id = e.dst and a.resolution = e.resolution and a.type = e.type')
  if (edges !== resolvedAssertions || matched !== edges) return 'edge and assertion correspondence'
  return rowLinkCheck(db)
}

/** The full-text index holds a row per symbol, and no assertion names a symbol, file or external symbol the snapshot lacks. */
export function rowLinkCheck(db: Database.Database): string | undefined {
  if (one(db, 'select count(*) n from symbol') !== one(db, 'select count(*) n from symbol_fts')) return 'full-text index size'
  const danglingSource = one(db, "select count(*) n from assertion a where (a.source_kind = 'symbol' and not exists (select 1 from symbol s where s.id = a.source_id)) or (a.source_kind = 'file' and not exists (select 1 from file f where f.id = a.source_id))")
  const danglingTarget = one(db, "select count(*) n from assertion a where (a.target_kind = 'symbol' and not exists (select 1 from symbol s where s.id = a.target_id)) or (a.target_kind = 'file' and not exists (select 1 from file f where f.id = a.target_id)) or (a.target_kind = 'external' and not exists (select 1 from external_symbol x where x.id = a.target_id))")
  return danglingSource || danglingTarget ? 'assertion references' : undefined
}
