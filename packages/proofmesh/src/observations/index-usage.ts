// Reads an index-usage export a person provides (#615, FR5504 to FR5506): PostgreSQL pg_stat_user_indexes and pg_stat_user_tables rows (JSON array, `{"rows": [...]}` or CSV with a header),
// or MySQL sys.schema_unused_indexes rows. Nothing connects anywhere. A row names tables and indexes and carries counters; there is no statement text, so no literal.
import fs from 'node:fs'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { csv } from './queries.js'

export const USAGE_FORMATS = ['pg-stat', 'mysql-unused-indexes'] as const
export type UsageFormat = (typeof USAGE_FORMATS)[number]
/** `index` is '' for a table's own counters: `scans` are then its index scans, with `seq_scans` and `seq_tuples_read` its sequential ones. */
export type UsageRow = { table: string; index: string; scans: number; tuples_read: number | null; tuples_fetched: number | null; seq_scans: number | null; seq_tuples_read: number | null; live_tuples: number | null }
export type UsageImport = { format: UsageFormat; source: string; window: { from: string; to: string }; servers: string[]; rows: UsageRow[] }

const MAX_FILE = 256 * 1024 * 1024
const NAMES = { 'pg-stat': 'a pg_stat_user_indexes or pg_stat_user_tables export', 'mysql-unused-indexes': 'a MySQL sys.schema_unused_indexes export' }
const bad = (file: string, format: UsageFormat, why: string) => new ProofmeshError('INVALID_ARGUMENT', `Cannot read ${file} as ${NAMES[format]}: ${why}`)

export function readIndexUsage(file: string, format: UsageFormat, o: { source?: string; from?: string; to?: string; server?: string } = {}): UsageImport {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
  if (fs.statSync(file).size > MAX_FILE) throw bad(file, format, `larger than ${MAX_FILE / 1024 / 1024} MiB`)
  const text = fs.readFileSync(file, 'utf8')
  let rows: unknown, info: Record<string, unknown> = {}
  try {
    if (/^\s*[[{]/.test(text)) {
      const doc = JSON.parse(text)
      if (doc && !Array.isArray(doc)) info = doc
      rows = Array.isArray(doc) ? doc : doc?.rows
    } else {
      const [head, ...body] = csv(text)
      rows = body.map((r) => Object.fromEntries(head!.map((h, i) => [h.trim(), r[i]])))
    }
  } catch (e) { throw bad(file, format, (e as Error).message) }
  if (!Array.isArray(rows)) throw bad(file, format, 'expected a JSON array of rows, an object with rows, or CSV with a header')
  const num = (r: Record<string, unknown>, key: string): number | null => {
    const v = r[key]
    if (v === undefined || v === null || v === '') return null
    const n = Number(v)
    if (!Number.isInteger(n) || n < 0) throw bad(file, format, `${key} is not a non-negative integer`)
    return n
  }
  const merged = new Map<string, UsageRow>()
  const add = (row: UsageRow) => {
    const k = `${row.table}\0${row.index}`, had = merged.get(k)
    if (!had) { merged.set(k, row); return }
    // The same name in two schemas, or two partitions: counters add.
    for (const f of ['scans', 'tuples_read', 'tuples_fetched', 'seq_scans', 'seq_tuples_read', 'live_tuples'] as const) (had as unknown as Record<string, number | null>)[f] = had[f] === null && row[f] === null ? null : (had[f] ?? 0) + (row[f] ?? 0)
  }
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) throw bad(file, format, 'a row is not an object')
    const r = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]))
    const name = (key: string) => (typeof r[key] === 'string' && r[key] ? (r[key] as string).replace(/"/g, '').toLowerCase() : undefined)
    if (format === 'mysql-unused-indexes') {
      const table = name('object_name'), index = name('index_name')
      if (!table || !index) throw bad(file, format, 'a row needs object_name and index_name')
      add({ table, index, scans: 0, tuples_read: null, tuples_fetched: null, seq_scans: null, seq_tuples_read: null, live_tuples: null })
      continue
    }
    const table = name('relname'), index = name('indexrelname')
    if (!table) throw bad(file, format, 'a row needs relname')
    if (index) {
      const scans = num(r, 'idx_scan')
      if (scans === null) throw bad(file, format, 'an index row needs idx_scan')
      add({ table, index, scans, tuples_read: num(r, 'idx_tup_read'), tuples_fetched: num(r, 'idx_tup_fetch'), seq_scans: null, seq_tuples_read: null, live_tuples: null })
    } else {
      const seq = num(r, 'seq_scan')
      if (seq === null) throw bad(file, format, 'a table row needs seq_scan (or the row is an index row without indexrelname)')
      add({ table, index: '', scans: num(r, 'idx_scan') ?? 0, tuples_read: null, tuples_fetched: null, seq_scans: seq, seq_tuples_read: num(r, 'seq_tup_read'), live_tuples: num(r, 'n_live_tup') })
    }
  }
  if (!merged.size) throw bad(file, format, 'no rows')
  if (info.server !== undefined && (typeof info.server !== 'string' || !info.server)) throw bad(file, format, 'server is not a string')
  const mtime = fs.statSync(file).mtime.toISOString()
  // Counters run from the last statistics reset when the export says when that was.
  const reset = typeof info.stats_reset === 'string' ? info.stats_reset : undefined
  const window = { from: o.from ?? reset ?? mtime, to: o.to ?? mtime }
  if (Number.isNaN(Date.parse(window.from)) || Number.isNaN(Date.parse(window.to))) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window must be RFC 3339 date-times`)
  if (Date.parse(window.from) > Date.parse(window.to)) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window starts after it ends`)
  const server = o.server ?? (typeof info.server === 'string' ? info.server : undefined)
  return { format, source: o.source ?? path.basename(file).replace(/\.[^.]*$/, ''), window, servers: server ? [server] : [], rows: [...merged.values()] }
}
