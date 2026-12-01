import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { GetTableReachData } from '../src/core/generated.js'
import { filterColumns, readPlans } from '../src/observations/plans.js'
import { fingerprint, normalise } from '../src/observations/sql.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { cli, indexedDataDir, tmpDir, tool } from './helpers.js'

// #615: auto_explain plans and index-usage exports, linked to query fingerprints and to the schema facts of #658. Synthetic: one SQL file declares the tables.
const DDL = `CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  status TEXT,
  note TEXT
);
CREATE INDEX ix_orders_customer ON orders (customer_id);
CREATE INDEX ix_orders_note ON orders (note);
`
const BY_STATUS = "SELECT id FROM orders WHERE status = 'secret-literal-77' AND note IS NOT NULL"
const BY_CUSTOMER = 'SELECT id FROM orders WHERE customer_id = 4242'
const TEXT_LOG = `2026-03-01 10:00:00 UTC [101] LOG:  duration: 52.311 ms  plan:
\tQuery Text: ${BY_STATUS}
\tSeq Scan on public.orders o  (cost=0.00..1500.00 rows=3 width=4) (actual time=0.010..52.000 rows=3 loops=1)
\t  Filter: (((status)::text = 'secret-literal-77'::text) AND (note IS NOT NULL))
\t  Rows Removed by Filter: 99997
2026-03-01 10:00:05 UTC [101] LOG:  duration: 40.000 ms  plan:
\tQuery Text: SELECT id FROM orders WHERE status = 'other-literal-12' AND note IS NOT NULL
\tSeq Scan on orders  (cost=0.00..1500.00 rows=3 width=4) (actual time=0.010..39.000 rows=2 loops=1)
\t  Filter: (((status)::text = 'other-literal-12'::text) AND (note IS NOT NULL))
\t  Rows Removed by Filter: 99998
2026-03-01 10:00:09 UTC [101] LOG:  duration: 1.500 ms  plan:
\tQuery Text: ${BY_CUSTOMER}
\tSeq Scan on orders  (cost=0.00..1500.00 rows=1 width=4) (actual time=0.010..1.400 rows=1 loops=1)
\t  Filter: (customer_id = 4242)
\t  Rows Removed by Filter: 99999
2026-03-01 10:00:12 UTC [101] LOG:  duration: 0.200 ms  plan:
\tQuery Text: SELECT id FROM orders WHERE note = 'x'
\tBitmap Heap Scan on orders  (cost=4.00..12.00 rows=1 width=4) (actual time=0.010..0.020 rows=1 loops=1)
\t  ->  Bitmap Index Scan on ix_orders_note  (cost=0.00..4.00 rows=1 width=0) (actual time=0.005..0.005 rows=1 loops=1)
`
const jsonPlan = (query: string, plan: unknown) => JSON.stringify({ 'Query Text': query, Plan: plan }, null, 2).split('\n').map((l) => `\t${l}`).join('\n')
const JSON_LOG = `2026-03-02 08:00:00 UTC [7] LOG:  duration: 12.000 ms  plan:
${jsonPlan("SELECT id FROM orders WHERE status = 'json-literal-9'", { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Alias: 'orders', Filter: "((status)::text = 'json-literal-9'::text)", 'Rows Removed by Filter': 500, 'Actual Loops': 2, 'Actual Total Time': 5 })}
`

let dataDir: string
let repoName: string
const write = (name: string, text: string) => { const f = path.join(tmpDir(), name); fs.writeFileSync(f, text); return f }
const run = (...args: string[]) => cli(['--data-dir', dataDir, 'observe', ...args])
const access = () => (tool(dataDir, 'get_table_reach', { table: 'orders' }).data as unknown as GetTableReachData).tables[0]!.access

describe('FR5500 FR5501 FR5502 FR5503 FR5504 FR5505 FR5506 FR5507 FR5508 FR5509 query plans and index usage', () => {
  beforeAll(async () => {
    const repo = tmpDir('pm-plans-')
    fs.mkdirSync(path.join(repo, 'db'))
    fs.writeFileSync(path.join(repo, 'db', 'schema.sql'), DDL)
    ;({ dataDir, repoId: repoName } = await indexedDataDir(repo))
  }, 240000)

  it('FR5500 FR5501 reads text and JSON auto_explain entries into scans per fingerprint, with the filter columns and rows removed', () => {
    const text = readPlans(write('text.log', TEXT_LOG))
    const seq = text.scans.filter((s) => s.node === 'seq_scan')
    // The two statements that differ only in a literal are one fingerprint.
    expect(seq.map((s) => [s.table, s.columns, s.plans, s.rows_removed, s.duration_ms])).toEqual(expect.arrayContaining([['orders', ['note', 'status'], 2, 199995, 92.311], ['orders', ['customer_id'], 1, 99999, 1.5]]))
    expect(text.scans.find((s) => s.node === 'index_scan')).toMatchObject({ table: 'orders', index: 'ix_orders_note' })
    expect(text.window).toEqual({ from: '2026-03-01T10:00:00.000Z', to: '2026-03-01T10:00:12.000Z' })
    const json = readPlans(write('json.log', JSON_LOG))
    expect(json.scans).toEqual([expect.objectContaining({ table: 'orders', node: 'seq_scan', columns: ['status'], rows_removed: 1000, fingerprint: fingerprint(normalise("SELECT id FROM orders WHERE status = 'x'")) })])
    expect(filterColumns("((a.created_at > now()) AND ((kind)::character varying = ANY ('{a,b}'::text[])))")).toEqual(['created_at', 'kind'])
  })

  it('FR5502 FR5503 imports plans, replaces the same source, window and server, and stores neither a literal nor a filter', () => {
    const file = write('plans.log', TEXT_LOG + JSON_LOG)
    const r = run('import-plans', repoName, file, '--source', 'prod-plans', '--server', 'pg-primary')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/scan rows imported for \S+ from prod-plans \(auto_explain\)/)
    expect(r.stdout).toMatch(/server pg-primary/)
    const again = run('import-plans', repoName, file, '--source', 'prod-plans', '--server', 'pg-primary')
    expect(again.stdout).toMatch(/replacing \d+/)
    const c = Catalog.open(dataDir)
    try {
      const dump = JSON.stringify(c.db.prepare('select * from observation_plan').all())
      for (const literal of ['secret-literal-77', 'other-literal-12', 'json-literal-9', '4242']) expect(dump).not.toContain(literal)
      expect(c.plans(c.repositories()[0]!.id).every((p) => p.server === 'pg-primary')).toBe(true)
    } finally { c.close() }
    expect(run('list', repoName).stdout).toMatch(/prod-plans/)
    // A file with no plan is refused.
    expect(run('import-plans', repoName, write('empty.log', 'LOG:  checkpoint complete\n')).status).toBe(1)
  })

  it('FR5504 FR5505 FR5506 reads pg_stat index and table rows (JSON and CSV) and MySQL unused indexes, refusing a bad row', () => {
    const idx = write('idx.csv', 'schemaname,relname,indexrelname,idx_scan,idx_tup_read,idx_tup_fetch\npublic,orders,ix_orders_customer,9100,9100,9000\npublic,orders,ix_orders_note,0,0,0\npublic,orders,orders_pkey,12,12,12\n')
    expect(run('import-index-usage', repoName, idx, '--format', 'pg-stat', '--server', 'pg-primary').stdout).toMatch(/3 usage rows imported .* 3 indexes, 1 never scanned/)
    const tbl = write('tbl.json', JSON.stringify({ server: 'pg-primary', stats_reset: '2026-02-01T00:00:00Z', rows: [{ relname: 'orders', seq_scan: 31, seq_tup_read: 3100000, idx_scan: 9112, n_live_tup: 100000 }] }))
    expect(run('import-index-usage', repoName, tbl, '--format', 'pg-stat', '--source', 'tables').stdout).toMatch(/1 usage row imported .* window 2026-02-01T00:00:00.000Z|window 2026-02-01T00:00:00Z/)
    const my = write('my.json', JSON.stringify([{ object_schema: 'shop', object_name: 'orders', index_name: 'ix_orders_status' }]))
    expect(run('import-index-usage', repoName, my, '--format', 'mysql-unused-indexes', '--source', 'mysql', '--server', 'mysql-1').stdout).toMatch(/1 usage row imported/)
    const badRow = run('import-index-usage', repoName, write('bad.json', JSON.stringify([{ relname: 'orders', indexrelname: 'x', idx_scan: -1 }])), '--format', 'pg-stat')
    expect(badRow.status).toBe(1)
    expect(badRow.stderr).toMatch(/idx_scan is not a non-negative integer/)
    expect(run('import-index-usage', repoName, idx, '--format', 'nonsense').status).toBe(1)
  })

  it('FR5507 links a scan to the imported query rows of the same fingerprint', () => {
    const stats = write('stats.json', JSON.stringify([{ query: 'SELECT id FROM orders WHERE customer_id = $1', calls: 120, total_exec_time: 600 }]))
    expect(run('import-queries', repoName, stats, '--format', 'pg-stat-statements').status).toBe(0)
    expect(access()!.scans.find((s) => s.columns.some((c) => c.name === 'customer_id'))!.observed_calls).toBe(120)
  })

  it('FR5507 FR5508 get_table_reach reports a sequential scan no index leads for as a candidate, and says when an index exists or the schema is unknown', () => {
    const a = access()!
    const seq = a.scans.filter((s) => s.node === 'seq_scan')
    const byStatus = seq.find((s) => s.columns.some((c) => c.name === 'note'))!
    // status and note: the index on note leads with a filter column, so the planner chose the scan despite it; status alone is not indexed, nor is the primary key a filter column.
    expect(byStatus.status).toBe('covering_index_exists')
    expect(byStatus.covering!.map((c) => c.name)).toEqual(['ix_orders_note'])
    expect(byStatus.columns.every((c) => c.symbol_id)).toBe(true)
    expect(byStatus.covering![0]!.symbol_id).toMatch(/\w/)
    expect(byStatus.plans).toBe(2)
    expect(byStatus.server).toBe('pg-primary')
    const json = seq.find((s) => s.source === 'prod-plans' && s.rows_removed === 1000)!
    expect(json.status).toBe('candidate_no_covering_index')
    expect(json.statement).not.toMatch(/json-literal/)
    expect(seq.find((s) => s.columns.some((c) => c.name === 'customer_id'))!.status).toBe('covering_index_exists')
    expect(a.scans.find((s) => s.node === 'index_scan')!.index!.name).toBe('ix_orders_note')
    const note = (tool(dataDir, 'get_table_reach', { table: 'orders' }).limitations as string[]).join(' ')
    expect(note).toMatch(/candidate to look at, not advice/)
  })

  it('FR5509 lists unused indexes and the table counters beside the schema index symbols, per server and window', () => {
    const a = access()!
    const note = a.index_usage.find((u) => u.index.name === 'ix_orders_note')!
    expect(note).toMatchObject({ unused: true, scans: 0, unique: false, columns: ['note'], server: 'pg-primary' })
    expect(note.index.symbol_id).toBeTruthy()
    expect(a.index_usage.find((u) => u.index.name === 'orders_pkey')).toMatchObject({ unused: false })
    // The MySQL entry names an index the DDL does not declare: it is listed, with no symbol and no columns, and its server stays its own.
    expect(a.index_usage.find((u) => u.index.name === 'ix_orders_status')).toMatchObject({ unused: true, columns: null, server: 'mysql-1', index: { symbol_id: null } })
    expect(a.table_usage).toEqual([expect.objectContaining({ seq_scans: 31, seq_tuples_read: 3100000, index_scans: 9112, live_tuples: 100000, server: 'pg-primary', source: 'tables' })])
  })
})
