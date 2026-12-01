// Migration safety findings (#611), after strong_migrations and Atlas lint: a non-concurrent index, a column drop or rename, an added NOT NULL, a type
// change and a backfill inside the DDL transaction, read from the folded migration timeline (#609). Each finding lists the code that still reads the
// dropped or renamed column, and its level rises when the table is shared across a workspace (#610) or hot in imported query statistics (#608).
import type Database from 'better-sqlite3'
import { openLinkFile } from '../links/index.js'
import { readSharedTables } from '../links/shared-tables.js'
import type { EvidenceStore } from '../evidence/store.js'
import type { Catalog } from '../meshstore/catalog.js'
import { findTables } from './table-reach.js'
import { type Ev, type Rule, schemaStates, type State } from './table-schema.js'
import { ormLoads } from './orm-loads.js'
import { readsModel } from './static-reads.js'
import { innermost, type Span } from './symbol-at.js'

/** A table whose imported statements add up to at least this many calls is hot. A constant, not a setting: the window is whatever a person imported. */
export const HOT_CALLS = 1000
/** Readers listed per finding; the count of all of them is `readers_total`. */
const MAX_READERS = 20

export type Level = 'note' | 'warning' | 'error'
const LEVELS: Level[] = ['note', 'warning', 'error']
const BASE: Record<Rule, Level> = { non_concurrent_index: 'note', backfill_in_ddl_transaction: 'note', drop_column: 'warning', rename_column: 'warning', add_not_null: 'warning', type_change: 'warning' }

export type Reader = { symbol_id: string; qualified_name: string; path: string; line: number; use: string }
export type MigrationFinding = {
  import: 'proofmesh'; tool: 'proofmesh migration-safety'; rule: Rule; level: Level; message: string
  path: string; line: number; end_line: null; rank: null; precision: null
  symbol: { id: string; kind: string; name: string; qualified_name: string } | null
  stale: null
  migration: {
    table: string; n: number; op: string; source: string; version?: string; revision?: string; column?: string; to?: string; type?: string; name?: string
    severity: { base: Level; raised_by: Array<'shared' | 'hot'> }
    shared?: { workspaces: string[]; repositories: string[]; basis: string }
    hot?: { calls: number; queries: number }
    readers: Reader[]; readers_total: number
    observed_queries: Array<{ fingerprint: string; calls: number; statement: string; site: { qualified_name: string; path: string; line: number } | null }>
  }
}

const lc = (s: string) => s.toLowerCase()
const norm = (s: string) => lc(s).replace(/_/g, '')
const bare = (qn: string) => lc(qn.slice(qn.lastIndexOf('.') + 1))
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

/** The tables two or more members of a workspace reach, by lower-cased name, for the workspaces this repository is in, read from each one's latest sealed link file. */
function sharedWith(catalog: Catalog, repositoryId: string): { tables: Map<string, { workspaces: string[]; repositories: string[]; basis: string }>; unavailable: string[] } {
  const tables = new Map<string, { workspaces: string[]; repositories: string[]; basis: string }>(), unavailable: string[] = []
  for (const w of catalog.workspaces().filter((x) => x.members.includes(repositoryId))) {
    const record = catalog.latestLinkFile(w.name)
    if (!record) continue
    try {
      const links = openLinkFile(catalog, record)
      try {
        const names = new Map((links.prepare('select repository_id, name from member').all() as Array<{ repository_id: string; name: string }>).map((m) => [m.repository_id, m.name]))
        for (const t of readSharedTables(links) ?? []) {
          if (!t.repositories.some((r) => r.repository_id === repositoryId)) continue
          const known = tables.get(t.key) ?? { workspaces: [], repositories: [], basis: t.basis }
          known.workspaces.push(w.name)
          for (const r of t.repositories) if (r.repository_id !== repositoryId) known.repositories.push(names.get(r.repository_id) ?? r.repository_id)
          if (t.basis === 'inferred') known.basis = 'inferred'
          tables.set(t.key, known)
        }
      } finally { links.close() }
    } catch { unavailable.push(w.name) }
  }
  for (const t of tables.values()) { t.workspaces = [...new Set(t.workspaces)].sort(); t.repositories = [...new Set(t.repositories)].sort() }
  return { tables, unavailable }
}

/** The code that references a property of an entity mapped to the table whose name is the column's, ignoring case and underscores, as the ORM comparison matches them. */
function readersOf(db: Database.Database, state: State, column: string, model: ReturnType<typeof readsModel>): Reader[] {
  const tables = findTables(db, bare(state.name), true).filter((t) => lc(t.qualified_name) === lc(state.name))
  const ids = tables.flatMap((t) => t.symbols.map((s) => s.id))
  if (!ids.length) return []
  const entities = db.prepare(`select distinct s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved' and e.dst in (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ qualified_name: string }>
  const members = db.prepare("select id, name, qualified_name from symbol where kind in ('property', 'field') and qualified_name like ? escape '\\'")
  const refs = db.prepare(`select a.source_id as source, a.detail, src.qualified_name as reader, a.site_path as path, min(e.start_line) as line from assertion a join symbol src on src.id = a.source_id
    join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id where a.type = 'references' and a.resolution = 'resolved' and a.target_id = ? group by a.id`)
  const out: Reader[] = []
  for (const entity of entities) {
    for (const m of members.all(`${escapeLike(entity.qualified_name)}.%`) as Array<{ id: string; name: string; qualified_name: string }>) {
      if (m.qualified_name.slice(entity.qualified_name.length + 1).includes('.') || norm(m.name) !== norm(column)) continue
      for (const r of refs.all(m.id) as Array<{ source: string; detail: string | null; reader: string; path: string; line: number }>) {
        // EF model configuration names the property to configure it, which is no read of the column.
        if (model.config.has(r.source)) continue
        out.push({ symbol_id: r.source, qualified_name: r.reader, path: r.path, line: r.line, use: ((r.detail ? (JSON.parse(r.detail) as { use?: string }).use : undefined) ?? 'read').replace(/,/g, ' ') })
      }
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.qualified_name < b.qualified_name ? -1 : 1)))
}

/**
 * The functions whose column sites touch the column (#666, from #663): what an ORM call loads or writes and the columns of the raw SQL a function runs,
 * for the table by its unqualified name and the column ignoring case and underscores. A whole-entity load is not listed: the entity's property references show what reads it. These are found by pattern, and see what the entity's
 * property references cannot: a Prisma or SQLAlchemy call, a written column, a raw statement.
 */
function siteReaders(sites: ReturnType<typeof ormLoads>, state: State, column: string): Reader[] {
  const here = (t: string | null) => t !== null && bare(t) === bare(state.name), is = (c: string) => norm(c) === norm(column)
  const at = (x: { symbol_id: string; qualified_name: string; path: string; line: number }, use: string): Reader => ({ symbol_id: x.symbol_id, qualified_name: x.qualified_name, path: x.path, line: x.line, use })
  return [
    ...sites.loads.filter((l) => here(l.table) && [...(l.select ?? []), ...l.used_in_query].some(is)).map((l) => at(l, 'load')),
    ...sites.writes.filter((w) => here(w.table) && w.columns.some(is)).map((w) => at(w, 'write')),
    ...sites.raw.filter((r) => r.resolved && r.columns.some((c) => here(c.table) && is(c.column))).map((r) => at(r, 'raw_sql')),
  ]
}

/** The readers by property reference, then the column sites that are not at a line already listed for the same function. */
const withSites = (readers: Reader[], found: Reader[]): Reader[] => {
  const seen = new Set(readers.map((r) => `${r.symbol_id}:${r.line}`))
  const extra = found.filter((r) => !seen.has(`${r.symbol_id}:${r.line}`) && seen.add(`${r.symbol_id}:${r.line}`))
  return [...readers, ...extra].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.qualified_name < b.qualified_name ? -1 : 1)))
}

const message = (e: Ev, rule: Rule, table: string, shown: { readers: number; shared?: string[]; hot?: number }): string => {
  const col = `${table}.${e.column ?? ''}`
  const base: Record<Rule, string> = {
    non_concurrent_index: `${e.unique ? 'Unique index' : 'Index'} ${e.constraint ?? ''} on ${table} (${(e.columns ?? []).join(', ')}) is built without ${e.source === 'ef' ? 'an Online or CreatedConcurrently annotation' : 'CONCURRENTLY'}, which blocks writes to the table while it builds on PostgreSQL`,
    drop_column: `Column ${col} is dropped${shown.readers ? `, and ${shown.readers} code site${shown.readers === 1 ? ' still reads' : 's still read'} it` : ''}`,
    rename_column: `Column ${col} is renamed to ${e.to ?? ''}${shown.readers ? `, and ${shown.readers} code site${shown.readers === 1 ? ' still reads' : 's still read'} the old name` : ''}`,
    add_not_null: e.op === 'add_column' ? `Column ${col} is added NOT NULL with no default, which fails on a table that has rows` : `Column ${col} is set NOT NULL, which scans the table under a lock and fails on a null`,
    type_change: `Column ${col} changes type to ${e.type ?? ''}, which rewrites the table or breaks its readers`,
    backfill_in_ddl_transaction: `A ${e.statement ?? ''} of ${table} runs in the same migration as its DDL, so its row locks are held inside the transaction that holds the DDL's locks`,
  }
  return base[rule] + (shown.shared ? `; the table is shared with ${shown.shared.join(', ')}` : '') + (shown.hot ? `; it is hot (${shown.hot} observed calls)` : '')
}

/**
 * Every finding of the folded migrations of the snapshot, in path and line order, and the same findings by table and timeline position for the
 * `schema.timeline` of get_table_reach.
 */
export function migrationFindings(db: Database.Database, store: EvidenceStore, catalog: Catalog, repositoryId: string): { findings: MigrationFinding[]; timeline: Map<string, Map<number, Array<{ rule: string; level: string }>>>; unavailable: string[] } {
  const states = schemaStates(db)
  const out: MigrationFinding[] = [], timeline = new Map<string, Map<number, Array<{ rule: string; level: string }>>>()
  if (![...states.values()].some((s) => s.events.some((e) => e.rules?.length))) return { findings: out, timeline, unavailable: [] }
  const { tables: shared, unavailable } = sharedWith(catalog, repositoryId)
  const queries = catalog.queryRows(repositoryId)
  const model = readsModel(db)
  let sites: ReturnType<typeof ormLoads> | undefined
  const files = new Map<string, Array<Span & { name: string; qualified_name: string }>>()
  const symbolsOf = (path: string) => {
    if (!files.has(path)) {
      const f = db.prepare("select id from file where path = ? and disposition = 'indexed'").get(path) as { id: string } | undefined
      files.set(path, f ? (db.prepare('select id, kind, name, qualified_name, start_line, end_line from symbol where file_id = ?').all(f.id) as Array<Span & { name: string; qualified_name: string }>) : [])
    }
    return files.get(path)!
  }
  for (const [key, s] of states) {
    const mine = queries.filter((q) => q.tables.includes(bare(s.name)))
    const calls = mine.reduce((n, q) => n + q.calls, 0)
    const sharing = shared.get(key)
    for (const [i, e] of s.events.entries()) {
      for (const rule of e.rules ?? []) {
        // Readers are what still read the old name: nothing does once a later change gives the table a column of that name again.
        const gone = rule === 'drop_column' || rule === 'rename_column'
        const all = gone && e.column && !s.columns.has(lc(e.column)) ? withSites(readersOf(db, s, e.column, model), siteReaders(sites ??= ormLoads(db, store, {}), s, e.column)) : []
        const observed = gone && e.column ? mine.filter((q) => q.columns.map(lc).includes(lc(e.column!))).map((q) => ({ fingerprint: q.fingerprint, calls: q.calls, statement: q.statement, site: q.site ? { qualified_name: q.site.name, path: q.site.path, line: q.site.start_line } : null })) : []
        const raised: Array<'shared' | 'hot'> = [...(sharing ? ['shared' as const] : []), ...(calls >= HOT_CALLS ? ['hot' as const] : [])]
        const level = LEVELS[Math.min(LEVELS.length - 1, LEVELS.indexOf(BASE[rule]) + raised.length)]!
        const at = innermost(symbolsOf(e.path).filter((x) => x.kind !== 'module'), e.line) ?? symbolsOf(e.path).find((x) => x.kind === 'module')
        out.push({
          import: 'proofmesh', tool: 'proofmesh migration-safety', rule, level,
          message: message(e, rule, s.name, { readers: all.length, ...(sharing ? { shared: sharing.repositories } : {}), ...(calls >= HOT_CALLS ? { hot: calls } : {}) }),
          path: e.path, line: e.line, end_line: null, rank: null, precision: null,
          symbol: at ? { id: at.id, kind: at.kind, name: at.name, qualified_name: at.qualified_name } : null, stale: null,
          migration: {
            table: s.name, n: i + 1, op: e.op, source: e.source, ...(e.version ? { version: e.version } : {}), ...(e.revision ? { revision: e.revision } : {}),
            ...(e.column ? { column: e.column } : {}), ...(e.to ? { to: e.to } : {}), ...(e.type ? { type: e.type } : {}), ...(e.constraint ? { name: e.constraint } : {}),
            severity: { base: BASE[rule], raised_by: raised },
            ...(sharing ? { shared: sharing } : {}), ...(calls >= HOT_CALLS ? { hot: { calls, queries: mine.length } } : {}),
            readers: all.slice(0, MAX_READERS), readers_total: all.length, observed_queries: observed,
          },
        })
        const rows = timeline.get(key) ?? new Map<number, Array<{ rule: string; level: string }>>()
        rows.set(i + 1, [...(rows.get(i + 1) ?? []), { rule, level }])
        timeline.set(key, rows)
      }
    }
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0)))
  return { findings: out, timeline, unavailable }
}

export const MIGRATION_NOTE = 'Migration safety findings are read from the SQL, Alembic, EF Core and Rails migration files without running them, after strong_migrations and Atlas lint: the dialect is not read, so the index rule is PostgreSQL\'s and the not-null and backfill rules assume a database whose DDL runs in a transaction; a table is shared when a sealed workspace link file says two members reach it, and hot when imported query statistics add up to '
  + `${HOT_CALLS} calls or more; readers are code that references a property of an entity mapped to the table whose name matches the column, plus the functions whose ORM loads (a select or a where that names it, not a whole-entity load) and writes or raw SQL name the column, found by pattern, so a read by reflection, a query key or SQL built at run time is missed (see observed_queries for what ran).`
