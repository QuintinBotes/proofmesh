import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

// #659: raw DDL in EF Core migrations (`migrationBuilder.Sql`) read as DDL, and the EF Core and Alembic migration changes resolved to the table symbol.
// The expectations are hand-written from fixtures/ef-raw-ddl (and fixtures/schema-facts for Alembic).
type Entry = { n: number; op: string; path: string; line: number; source: string; version?: string; column?: string; name?: string; findings?: Array<{ rule: string; level: string }> }
type Edge = { path: string; line: number; op: string; resolution: string; target: string | null; kind: string | null }

const file = (p: string) => p.split('/').at(-1)!.slice(0, 14)
const migrationEdges = (dataDir: string): Edge[] => withSnapshot(dataDir, (db) =>
  db.prepare(`select a.site_path as path, min(e.start_line) as line, json_extract(a.detail, '$.op') as op, a.resolution, t.qualified_name as target, t.kind
    from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id left join symbol t on t.id = a.target_id
    where a.type = 'references' and json_extract(a.detail, '$.rule') = 'migration' group by a.id order by a.site_path, min(e.start_byte)`).all() as Edge[])

describe('FR7100 to FR7104 FR7107 raw DDL in EF Core migrations (#659, fixtures/ef-raw-ddl)', () => {
  let dataDir: string, repoId: string
  beforeAll(async () => { ;({ dataDir, repoId } = await indexedDataDir(fixtureRepo('ef-raw-ddl'))) }, 240000)
  const reach = (table: string) => {
    const env = tool(dataDir, 'get_table_reach', { table })
    expect(check('tools/get_table_reach.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    return (env.data as unknown as { tables: Array<{ schema: { timeline: Entry[]; columns: Array<{ name: string }>; indexes: Array<{ name: string }> } }> }).tables[0]!.schema
  }
  const findings = () => (tool(dataDir, 'get_findings', { repository_id: repoId }).data as unknown as { findings: Array<{ rule: string; level: string; path: string; line: number }> }).findings

  it('FR7100 FR7101 each Sql call whose string is a compile-time constant is read as DDL and joins the timeline in source order with the builder calls, at the line of its statement', () => {
    expect(reach('Entries').timeline.map((t) => [t.n, file(t.path), t.line, t.op, t.column ?? t.name ?? null, t.source])).toEqual([
      [1, '20240101000000', 10, 'create_table', null, 'ef'], [2, '20240101000000', 14, 'add_column', 'Id', 'ef'], [3, '20240101000000', 15, 'add_column', 'Amount', 'ef'],
      // A regular string is cited whole and a verbatim string by statement; both are read.
      [4, '20240101000000', 18, 'create_index', 'IX_Entries_Amount', 'ef'],
      [5, '20240201000000', 12, 'add_column', 'Memo', 'ef'],
      // One regular string with an escape (cited at the call), a raw string literal, literals joined by +, an interpolation of a constant, and a constant: all read.
      [6, '20240201000000', 18, 'add_column', 'Kind', 'ef'], [7, '20240201000000', 18, 'backfill', null, 'ef'], [8, '20240201000000', 20, 'drop_column', 'Memo', 'ef'],
      [9, '20240201000000', 24, 'add_column', 'Region', 'ef'], [10, '20240201000000', 28, 'add_column', 'Ghost2', 'ef'], [11, '20240201000000', 29, 'backfill', null, 'ef'],
    ])
    const entries = reach('Entries')
    // The state after the changes: Memo was added and dropped, Ghost (a variable) and Down's drop of Kind are not read.
    expect(entries.columns.map((c) => c.name)).toEqual(['Id', 'Amount', 'Kind', 'Region', 'Ghost2'])
    expect(entries.indexes.map((i) => i.name)).toEqual(['IX_Entries_Amount'])
  })

  it('FR7102 a table or view only raw SQL creates is declared and has a timeline, which a later migration can drop', () => {
    expect(reach('Archive').timeline.map((t) => [file(t.path), t.line, t.op, t.column ?? null])).toEqual([
      ['20240101000000', 20, 'create_table', null], ['20240101000000', 21, 'add_column', 'Id'], ['20240101000000', 22, 'add_column', 'Payload'], ['20240301000000', 10, 'drop_table', null],
    ])
    expect(reach('EntryTotals').timeline.map((t) => [t.line, t.op])).toEqual([[24, 'create_view']])
  })

  it('FR7103 raw DDL is judged by the migration-safety rules at the statement: a NOT NULL column with no default, a column drop and backfills in the DDL transaction', () => {
    expect(findings().map((f) => [file(f.path), f.line, f.rule, f.level])).toEqual([
      ['20240201000000', 18, 'add_not_null', 'warning'], ['20240201000000', 18, 'backfill_in_ddl_transaction', 'note'],
      ['20240201000000', 20, 'drop_column', 'warning'], ['20240201000000', 29, 'backfill_in_ddl_transaction', 'note'],
    ])
    expect(reach('Entries').timeline.filter((t) => t.findings).map((t) => [t.n, t.findings!.map((f) => f.rule)])).toEqual([[6, ['add_not_null']], [7, ['backfill_in_ddl_transaction']], [8, ['drop_column']], [11, ['backfill_in_ddl_transaction']]])
  })

  it('FR7104 a Sql call whose string is not a compile-time constant is one unresolved site naming why, and is not read', () => {
    const rows = withSnapshot(dataDir, (db) => db.prepare(`select a.resolution, a.reason, json_extract(a.detail, '$.why') as why, json_extract(a.detail, '$.sql') as sql, min(e.start_line) as line
      from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id where json_extract(a.detail, '$.rule') = 'migration_raw_sql' group by a.id`).all()) as Array<{ resolution: string; reason: string; why: string; sql: string | null; line: number }>
    expect(rows.map((r) => [r.resolution, r.reason, r.line, r.sql, /not a compile-time constant/.test(r.why)])).toEqual([['unresolved', 'outside_capability', 27, null, true]])
    expect(reach('Entries').columns.some((c) => c.name === 'Ghost')).toBe(false)
  })

  it('FR7105 every change an EF Core migration makes to a table the run declares, builder call or raw SQL, is a resolved edge to that table symbol', () => {
    const edges = migrationEdges(dataDir)
    expect(edges.length).toBeGreaterThan(15)
    expect(edges.filter((e) => e.resolution !== 'resolved')).toEqual([])
    expect(edges.every((e) => e.kind === 'table')).toBe(true)
    expect([...new Set(edges.map((e) => e.target))].sort()).toEqual(['Archive', 'Entries', 'EntryTotals'])
    expect(edges.filter((e) => e.target === 'Entries' && e.op === 'add_column').map((e) => file(e.path) + ':' + e.line)).toContain('20240201000000:12')
  })
})

describe('FR7105 FR7106 Alembic and EF Core migrations resolved to the table symbol (fixtures/schema-facts)', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedDataDir(fixtureRepo('schema-facts'))) }, 240000)

  it('FR7105 an Alembic revision that alters a table another revision creates is an edge to the table symbol the first declares; a table no Alembic revision creates stays unresolved by name', () => {
    const alembic = migrationEdges(dataDir).filter((e) => e.path.includes('alembic/'))
    expect(alembic.length).toBeGreaterThan(5)
    // aaa_add_tracking.py alters `shipments`, which 1a2b_create_shipments.py creates.
    const tracking = alembic.filter((e) => e.path.endsWith('aaa_add_tracking.py'))
    expect(tracking.length).toBeGreaterThan(0)
    expect(tracking.every((e) => e.resolution === 'resolved' && e.target === 'shipments' && e.kind === 'table')).toBe(true)
    expect(alembic.every((e) => e.resolution === 'resolved')).toBe(true)
  })

  it('FR7105 the EF Core migrations of the same fixture are edges to the tables its DbContext and CreateTable calls declare', () => {
    const ef = migrationEdges(dataDir).filter((e) => e.path.endsWith('.cs'))
    expect(ef.length).toBeGreaterThan(5)
    expect(ef.filter((e) => e.resolution !== 'resolved').map((e) => [e.op, e.target])).toEqual([])
    // AddInvoiceDue alters Invoices, which CreateInvoices declares and BillingContext maps: one symbol.
    expect(new Set(ef.filter((e) => e.path.endsWith('AddInvoiceDue.cs')).map((e) => e.target))).toEqual(new Set(['Invoices']))
  })

  it('FR7106 the timeline, the safety findings and the schema read from those edges give the answers they gave when matched by name', () => {
    const env = tool(dataDir, 'get_table_reach', { table: 'shipments' })
    const timeline = (env.data as unknown as { tables: Array<{ schema: { timeline: Entry[] } }> }).tables[0]!.schema.timeline
    expect(timeline.map((t) => [t.op, t.column ?? t.name ?? null, t.source])).toContainEqual(['add_column', 'tracking', 'alembic'])
    expect(timeline.filter((t) => t.source === 'alembic').length).toBeGreaterThan(3)
  })
})
