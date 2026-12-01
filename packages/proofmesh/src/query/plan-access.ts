// How a table was accessed in the imported plans and index-usage exports (#615, FR5507 to FR5509), set beside the schema DDL and migrations declare (#609).
// A sequential scan whose filter names columns that no index of the table leads with is a candidate ("no index covers these filter columns"), never advice:
// the planner may be right (a small table, a filter that keeps most rows), and an index the DDL files do not show may exist. Unused indexes come from the usage export.
import type Database from 'better-sqlite3'
import type { Catalog } from '../meshstore/catalog.js'
import type { Table } from './table-reach.js'
import type { TableSchema } from './table-schema.js'

type Ref = { name: string; symbol_id: string | null }
export type Access = {
  scans: Array<{
    fingerprint: string; statement: string; node: 'seq_scan' | 'index_scan'; index?: Ref; columns: Ref[]; plans: number; rows_removed: number; duration_ms: number
    source: string; window: { from: string; to: string }; server: string | null; observed_calls: number
    sites: Array<{ symbol_key: string; qualified_name: string; path: string; line: number }>
    /** Sequential scans only: a candidate when no index leads with a filter column; `covering_index_exists` when one does and the planner scanned anyway; `schema_unknown` when no DDL declares the table. */
    status?: 'candidate_no_covering_index' | 'covering_index_exists' | 'schema_unknown' | 'no_filter'
    covering?: Ref[]
  }>
  index_usage: Array<{ index: Ref; columns: string[] | null; unique: boolean | null; scans: number; tuples_read: number | null; tuples_fetched: number | null; unused: boolean; enforces_constraint: boolean | null; source: string; window: { from: string; to: string }; server: string | null }>
  table_usage: Array<{ seq_scans: number | null; seq_tuples_read: number | null; index_scans: number; live_tuples: number | null; source: string; window: { from: string; to: string }; server: string | null }>
}

const lc = (s: string) => s.toLowerCase()
/** An index column as a plain name: no direction, no operator class. An expression stays whole and matches no filter column. */
const lead = (c: string | undefined) => lc((c ?? '').trim().split(/\s+/)[0] ?? '')

export function planAccess(db: Database.Database, catalog: Catalog, repositoryId: string, table: Table, schema: TableSchema | undefined): Access | undefined {
  const name = lc(table.name), plans = catalog.plans(repositoryId).filter((p) => p.table === name), usage = catalog.indexUsage(repositoryId).filter((u) => u.table === name)
  if (!plans.length && !usage.length) return undefined
  // #658 declares a column as a `field` symbol and an index as a `property` symbol, both named `<table>.<member>`.
  const symbol = (kind: string, like: string, member: string): Ref => ({ name: member, symbol_id: (db.prepare(`select id from symbol where kind = ? and signature like ? and lower(qualified_name) = ? order by start_byte limit 1`).get(kind, like, `${lc(table.qualified_name)}.${lc(member)}`) as { id: string } | undefined)?.id ?? null })
  const column = (m: string) => symbol('field', 'column%', schema?.columns.find((c) => lc(c.name) === lc(m))?.name ?? m)
  const index = (m: string) => symbol('property', '%index%', m)
  const indexes = schema ? [...schema.indexes.map((i) => ({ name: i.name, columns: i.columns, unique: i.unique })), ...(schema.primary_key ? [{ name: schema.primary_key.name ?? 'primary key', columns: schema.primary_key.columns, unique: true, primary: true }] : [])] : []
  const queries = catalog.queryRows(repositoryId)
  return {
    scans: plans.map((p) => {
      const seen = queries.filter((q) => q.fingerprint === p.fingerprint)
      const sites = new Map(seen.flatMap((q) => (q.site ? [[q.site.stable_key, { symbol_key: q.site.stable_key, qualified_name: q.site.name, path: q.site.path, line: q.site.start_line }] as const] : [])))
      const filter = new Set(p.columns.map(lc)), covering = indexes.filter((i) => filter.has(lead(i.columns[0])))
      const status = p.node !== 'seq_scan' ? undefined : !p.columns.length ? 'no_filter' as const : !schema ? 'schema_unknown' as const : covering.length ? 'covering_index_exists' as const : 'candidate_no_covering_index' as const
      return {
        fingerprint: p.fingerprint, statement: p.statement, node: p.node, ...(p.index ? { index: index(p.index) } : {}), columns: p.columns.map(column), plans: p.plans, rows_removed: p.rows_removed, duration_ms: p.duration_ms,
        source: p.source, window: p.window, server: p.server || null, observed_calls: seen.reduce((n, q) => n + q.calls, 0), sites: [...sites.values()],
        ...(status ? { status } : {}), ...(status === 'covering_index_exists' ? { covering: covering.map((i) => index(i.name)) } : {}),
      }
    }),
    index_usage: usage.filter((u) => u.index).map((u) => {
      const declared = indexes.find((i) => lc(i.name) === u.index)
      return { index: index(declared?.name ?? u.index), columns: declared?.columns ?? null, unique: declared ? declared.unique : null, scans: u.scans, tuples_read: u.tuples_read, tuples_fetched: u.tuples_fetched, unused: u.scans === 0, enforces_constraint: declared ? declared.unique : null, source: u.source, window: u.window, server: u.server || null }
    }),
    table_usage: usage.filter((u) => !u.index).map((u) => ({ seq_scans: u.seq_scans, seq_tuples_read: u.seq_tuples_read, index_scans: u.scans, live_tuples: u.live_tuples, source: u.source, window: u.window, server: u.server || null })),
  }
}
