import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { cli, fixtureRepo, indexedDataDir, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

// #611: migration safety findings, after strong_migrations and Atlas lint, on fixtures/migration-safety (Flyway SQL and a TypeORM entity, a second
// repository for a shared table, a query import for a hot one) and on fixtures/schema-facts (Alembic and EF Core migrations).
type Migration = {
  table: string; n: number; op: string; source: string; column?: string; to?: string
  severity: { base: string; raised_by: string[] }; shared?: { workspaces: string[]; repositories: string[]; basis: string }; hot?: { calls: number; queries: number }
  readers: Array<{ qualified_name: string; path: string; line: number; use: string }>; readers_total: number
  observed_queries: Array<{ calls: number; statement: string }>
}
type Finding = { import: string; tool: string; rule: string; level: string; message: string; path: string; line: number; symbol: { qualified_name: string } | null; stale: null; migration?: Migration }
type Timeline = Array<{ n: number; op: string; path: string; line: number; statement?: string; findings?: Array<{ rule: string; level: string }> }>

const run = (d: string, ...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const copy = (from: string) => { const to = tmpDir('pm-ms-'); fs.cpSync(from, to, { recursive: true }); return to }
const SAMPLE = path.join(ROOT, 'fixtures', 'migration-safety')

describe('FR4200 to FR4207 migration safety findings (#611, fixtures/migration-safety)', () => {
  let dataDir: string, repoId: string, roots: { repo: string; warehouse: string }
  const findings = (input: Record<string, unknown> = {}) => {
    const env = tool(dataDir, 'get_findings', { repository_id: repoId, ...input })
    expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    return { all: (env.data as unknown as { findings: Finding[] }).findings, total: (env.data as unknown as { total: number }).total, limitations: env.limitations.join('\n') }
  }
  const summary = (all: Finding[]) => all.map((f) => [path.basename(f.path).split('__')[0], f.line, f.rule, f.level])
  const BASE = [
    ['V2', 1, 'non_concurrent_index', 'note'],
    ['V3', 1, 'add_not_null', 'warning'],
    ['V3', 3, 'add_not_null', 'warning'],
    ['V3', 4, 'type_change', 'warning'],
    ['V4', 1, 'drop_column', 'warning'],
    ['V4', 2, 'rename_column', 'warning'],
    ['V5', 2, 'backfill_in_ddl_transaction', 'note'],
  ]
  beforeAll(async () => {
    roots = { repo: copy(path.join(SAMPLE, 'repo')), warehouse: copy(path.join(SAMPLE, 'warehouse')) }
    ;({ dataDir, repoId } = await indexedDataDir(roots.repo))
  }, 240000)

  it('FR4200 flags a non-concurrent index, an added NOT NULL, a type change, a drop, a rename and a backfill in the DDL transaction, and nothing safe', () => {
    const { all, total } = findings()
    expect(summary(all)).toEqual(BASE)
    expect(total).toBe(BASE.length)
    // Not flagged: the index on the table V1 creates, CONCURRENTLY, a NOT NULL with a default, and a backfill in a file with no DDL (V6).
    expect(all.some((f) => /V1__|V6__/.test(f.path))).toBe(false)
    expect(all.filter((f) => f.path.includes('V3__') && f.line === 2)).toEqual([])
    expect(all.filter((f) => f.path.includes('V2__') && f.line === 2)).toEqual([])
  })

  it('FR4206 the migration relationships record a backfill statement, CONCURRENTLY and a column default', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select json_extract(detail, '$.op') as op, json_extract(detail, '$.statement') as statement, json_extract(detail, '$.concurrent') as concurrent, json_extract(detail, '$.default') as dflt, json_extract(detail, '$.column') as col, json_extract(detail, '$.constraint') as name, site_path as path from assertion where type = 'references' and json_extract(detail, '$.rule') = 'migration' and (json_extract(detail, '$.op') = 'backfill' or json_extract(detail, '$.concurrent') is not null or json_extract(detail, '$.default') is not null) order by site_path, id").all() as Array<Record<string, string | null>>
      expect(rows.map((r) => [path.basename(r.path!).split('__')[0], r.op, r.statement, r.concurrent, r.dflt, r.col ?? r.name])).toEqual([
        ['V1', 'add_column', null, null, 'true', 'stock'],
        ['V2', 'create_index', null, 'true', null, 'ix_product_name'],
        ['V3', 'add_column', null, null, 'true', 'region'],
        ['V5', 'backfill', 'update', null, null, null],
        ['V6', 'backfill', 'update', null, null, null],
      ])
    })
  })

  it('FR4201 each finding says what changed, where, and which symbol holds the line, as an imported finding does', () => {
    const { all } = findings()
    const drop = all.find((f) => f.rule === 'drop_column')!
    expect(drop).toMatchObject({ import: 'proofmesh', tool: 'proofmesh migration-safety', stale: null, path: 'db/migration/V4__retire_columns.sql', line: 1, symbol: { qualified_name: 'db/migration/V4__retire_columns' } })
    expect(drop.message).toBe('Column product.notes is dropped, and 3 code sites still read it')
    expect(drop.migration).toMatchObject({ table: 'product', op: 'drop_column', source: 'sql', column: 'notes', severity: { base: 'warning', raised_by: [] } })
    expect(all.find((f) => f.rule === 'rename_column')!.migration).toMatchObject({ op: 'rename_column', column: 'sku', to: 'code' })
    expect(all.find((f) => f.rule === 'backfill_in_ddl_transaction')!.message).toContain('A update of product runs in the same migration as its DDL')
    expect(all.find((f) => f.rule === 'type_change')!.message).toBe('Column product.price changes type to NUMERIC(12, 2), which rewrites the table or breaks its readers')
  })

  it('FR4202 a dropped or renamed column lists the code that still references the mapped entity member, with the use recorded', () => {
    const { all } = findings()
    const drop = all.find((f) => f.rule === 'drop_column')!.migration!
    expect(drop.readers_total).toBe(3)
    // The TypeScript adapter records a property reference as a value use, whether the code reads the property or assigns it.
    expect(drop.readers.map((r) => [r.qualified_name, r.path, r.use])).toEqual([
      ['src/products:ProductService.annotated', 'src/products.ts', 'value'],
      ['src/products:ProductService.clearNotes', 'src/products.ts', 'value'],
      // A TypeORM update that sets the column: the property reference (an object key) and the column site are on one line, and listed once.
      ['src/reports:ReportService.retire', 'src/reports.ts', 'property_key'],
    ])
    expect(drop.readers[0]!.line).toBe(19)
    const rename = all.find((f) => f.rule === 'rename_column')!.migration!
    expect(rename.readers.map((r) => r.qualified_name.split('.').slice(-1)[0])).toEqual(['skus', 'codes'])
    // FR5202: the raw statement of codes names sku, which is how the column sites see a reader the entity's properties do not.
    expect(rename.readers.map((r) => r.use)).toEqual(['value', 'raw_sql'])
    // A rule about no column has nothing to read.
    expect(all.find((f) => f.rule === 'type_change')!.migration).toMatchObject({ readers: [], readers_total: 0, observed_queries: [] })
  })

  it('FR4205 get_table_reach marks each timeline entry that breaks a rule, and lists a backfill as a change of the table', () => {
    const env = tool(dataDir, 'get_table_reach', { repository_id: repoId, table: 'product' })
    expect(check('tools/get_table_reach.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const timeline = (env.data as unknown as { tables: Array<{ schema: { timeline: Timeline } }> }).tables[0]!.schema.timeline
    expect(timeline.filter((e) => e.findings).map((e) => [path.basename(e.path).split('__')[0], e.line, e.op, e.findings!.map((f) => `${f.rule}:${f.level}`)])).toEqual([
      ['V2', 1, 'create_index', ['non_concurrent_index:note']],
      ['V3', 1, 'add_column', ['add_not_null:warning']],
      ['V3', 3, 'alter_column', ['add_not_null:warning']],
      ['V3', 4, 'alter_column', ['type_change:warning']],
      ['V4', 1, 'drop_column', ['drop_column:warning']],
      ['V4', 2, 'rename_column', ['rename_column:warning']],
      ['V5', 2, 'backfill', ['backfill_in_ddl_transaction:note']],
    ])
    expect(timeline.filter((e) => e.op === 'backfill').map((e) => [path.basename(e.path).split('__')[0], e.statement])).toEqual([['V5', 'update'], ['V6', 'update']])
    expect(env.limitations.join('\n')).toMatch(/migration safety rule[\s\S]*dialect is not read/)
  })

  it('FR4204 findings are filtered by path and by symbol like imported ones, and the answer says what they rest on', () => {
    expect(summary(findings({ paths: ['db/migration/V4__retire_columns.sql'] }).all)).toEqual([['V4', 1, 'drop_column', 'warning'], ['V4', 2, 'rename_column', 'warning']])
    expect(findings({ paths: ['src/products.ts'] }).all).toEqual([])
    const { limitations } = findings()
    expect(limitations).toMatch(/No SARIF file is imported/)
    expect(limitations).toMatch(/proofmesh migration-safety[\s\S]*without running them[\s\S]*reflection, a query key or SQL built at run time is missed/)
  })

  it('FR4203 a table shared with another repository of a workspace raises each finding one step, and the finding names the others', () => {
    const { repo, warehouse } = roots
    run(dataDir, 'repo', 'add', warehouse, '--name', 'warehouse')
    run(dataDir, 'index', warehouse)
    run(dataDir, 'workspace', 'add', 'shop', repo, warehouse)
    run(dataDir, 'workspace', 'link', 'shop')
    const { all } = findings()
    expect(summary(all).map((r) => r[3])).toEqual(['warning', 'error', 'error', 'error', 'error', 'error', 'warning'])
    expect(all.every((f) => f.migration!.severity.raised_by.join() === 'shared')).toBe(true)
    expect(all[0]!.migration).toMatchObject({ severity: { base: 'note' }, shared: { workspaces: ['shop'], repositories: ['warehouse'], basis: 'inferred' } })
    expect(all[4]!.message).toBe('Column product.notes is dropped, and 3 code sites still read it; the table is shared with warehouse')
  })

  it('FR4203 a table whose imported statements add up to 1,000 calls is hot and raises each finding one more step, to error at most; the statements that name the column are listed', () => {
    const before = findings().all
    run(dataDir, 'observe', 'import-queries', repoId, path.join(SAMPLE, 'pg_stat_statements.json'), '--format', 'pg-stat-statements')
    const { all } = findings()
    expect(summary(all).map((r) => r[3])).toEqual(Array(7).fill('error'))
    expect(all.map((f) => f.migration!.severity.raised_by.join())).toEqual(Array(7).fill('shared,hot'))
    expect(all[0]!.migration!.hot).toEqual({ calls: 1520, queries: 2 })
    expect(all[0]!.message).toBe('Index ix_product_sku on product (sku) is built without CONCURRENTLY, which blocks writes to the table while it builds on PostgreSQL; the table is shared with warehouse; it is hot (1520 observed calls)')
    const drop = all.find((f) => f.rule === 'drop_column')!.migration!
    expect(drop.observed_queries.map((q) => [q.calls, q.statement])).toEqual([[1500, expect.stringContaining('notes')]])
    expect(all.find((f) => f.rule === 'rename_column')!.migration!.observed_queries).toEqual([])
    expect(before).toHaveLength(7)
  })
})

describe('FR4200 FR4205 migration safety across Flyway, Alembic and EF Core migrations (fixtures/schema-facts)', () => {
  let dataDir: string, repoId: string
  beforeAll(async () => {
    ;({ dataDir, repoId } = await indexedDataDir(fixtureRepo('schema-facts')))
  }, 240000)

  it('FR4200 reads a drop, a rename, a NOT NULL and a type change from each tool, and does not judge what a tool cannot say', () => {
    const env = tool(dataDir, 'get_findings', { repository_id: repoId })
    expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const all = (env.data as unknown as { findings: Finding[] }).findings
    expect(all.map((f) => [f.migration!.source, path.basename(f.path), f.line, f.rule, f.migration!.table, f.migration!.column ?? null])).toEqual([
      ['sql', 'legacy.sql', 12, 'rename_column', 'legacy.audit_log', 'payload'],
      ['sql', 'legacy.sql', 13, 'drop_column', 'legacy.audit_log', 'created'],
      ['sql', 'V10__drop_note.sql', 1, 'drop_column', 'orders', 'note'],
      ['sql', 'V10__drop_note.sql', 2, 'rename_column', 'orders', 'created_at'],
      ['alembic', 'aaa_add_tracking.py', 12, 'add_not_null', 'shipments', 'carrier'],
      ['ef', '20240201000000_AddInvoiceDue.cs', 17, 'type_change', 'Invoices', 'Number'],
    ])
    // Not judged: the EF AlterColumn that restates a column that was NOT NULL already, the nullable Alembic and EF column adds, the Flyway default NOT NULL,
    // the Alembic drop_index, and the Alembic op.execute of a text() construct and the drop_column of a variable.
    expect(all.some((f) => f.rule === 'add_not_null' && f.migration!.source === 'ef')).toBe(false)
  })
})

describe('FR4200 an Alembic revision is judged by what its op calls say (fixtures/migration-safety/alembic)', () => {
  it('FR4200 an added column with a server_default, an index with postgresql_concurrently and an index on the table the revision creates are safe; a plain index, a NOT NULL without a default and an op.execute backfill are not', async () => {
    const { dataDir, repoId } = await indexedDataDir(copy(path.join(SAMPLE, 'alembic')))
    const env = tool(dataDir, 'get_findings', { repository_id: repoId })
    expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const all = (env.data as unknown as { findings: Finding[] }).findings
    expect(all.map((f) => [path.basename(f.path), f.line, f.rule, f.migration!.source, f.level])).toEqual([
      ['0002_ship_tracking.py', 11, 'add_not_null', 'alembic', 'warning'],
      ['0002_ship_tracking.py', 13, 'non_concurrent_index', 'alembic', 'note'],
      ['0002_ship_tracking.py', 14, 'backfill_in_ddl_transaction', 'alembic', 'note'],
    ])
  }, 120000)
})

describe('FR5200 FR5201 an EF Core migration is judged by the annotations and arguments it names (fixtures/migration-safety/efcore)', () => {
  let all: Finding[]
  beforeAll(async () => {
    const { dataDir, repoId } = await indexedDataDir(copy(path.join(SAMPLE, 'efcore')))
    const env = tool(dataDir, 'get_findings', { repository_id: repoId })
    expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    all = (env.data as unknown as { findings: Finding[] }).findings
  }, 240000)

  it('FR5200 a CreateIndex on an existing table without an Online or CreatedConcurrently annotation is flagged; one with it, and one on the table the file creates, are not; Online false is', () => {
    expect(all.filter((f) => f.rule === 'non_concurrent_index').map((f) => [path.basename(f.path).slice(0, 8), f.line, f.migration!.source, f.level, f.message])).toEqual([
      ['20240201', 10, 'ef', 'note', 'Index IX_Orders_Code on Orders (Code) is built without an Online or CreatedConcurrently annotation, which blocks writes to the table while it builds on PostgreSQL'],
      ['20240201', 27, 'ef', 'note', 'Index IX_Orders_Code_Sku on Orders (Code, Sku) is built without an Online or CreatedConcurrently annotation, which blocks writes to the table while it builds on PostgreSQL'],
    ])
  })

  it('FR5201 an AddColumn that is NOT NULL with no defaultValue, defaultValueSql, computed or identity value is flagged; the others, and a nullable one, are not', () => {
    expect(all.filter((f) => f.rule === 'add_not_null').map((f) => [f.line, f.migration!.column, f.migration!.source, f.level])).toEqual([
      [33, 'Barcode', 'ef', 'warning'],
      [66, 'Memo', 'ef', 'warning'],
    ])
    expect(all).toHaveLength(4)
  })

  it('FR5204 FR6201 a Rails migration (db/migrate/*.rb), left to #659 by FR5204, is read now: a dropped column and a plain index on a table an earlier migration made are findings', async () => {
    const root = copy(path.join(SAMPLE, 'efcore'))
    fs.mkdirSync(path.join(root, 'db', 'migrate'), { recursive: true })
    fs.writeFileSync(path.join(root, 'db', 'migrate', '20240301000000_drop_note.rb'), 'class DropNote < ActiveRecord::Migration[7.1]\n  def change\n    remove_column :orders, :note\n    add_index :orders, :sku\n  end\nend\n')
    const { dataDir, repoId } = await indexedDataDir(root)
    const env = tool(dataDir, 'get_findings', { repository_id: repoId })
    expect((env.data as unknown as { findings: Finding[] }).findings.filter((f) => f.path.endsWith('.rb')).map((f) => [f.line, f.rule])).toEqual([[3, 'drop_column'], [4, 'non_concurrent_index']])
    expect((env.data as unknown as { findings: Finding[] }).findings).toHaveLength(all.length + 2)
  }, 240000)
})

describe('FR5202 FR5203 a dropped column lists the functions whose ORM calls and raw SQL name it, and a Prisma migration.sql is judged (fixtures/migration-safety/prisma)', () => {
  it('FR5203 a Prisma migration flags the index and the NOT NULL column it adds to an existing table, and not the CONCURRENTLY index, the default, or the table it creates', async () => {
    const { dataDir, repoId } = await indexedDataDir(copy(path.join(SAMPLE, 'prisma')))
    const env = tool(dataDir, 'get_findings', { repository_id: repoId })
    expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const all = (env.data as unknown as { findings: Finding[] }).findings
    expect(all.map((f) => [path.basename(path.dirname(f.path)).slice(0, 8), f.line, f.rule, f.migration!.column ?? f.migration!.table])).toEqual([
      ['20240201', 2, 'add_not_null', 'tier'],
      ['20240201', 4, 'drop_column', 'nickname'],
      ['20240201', 7, 'non_concurrent_index', 'customer'],
    ])
    // FR5202: the Prisma load, the Prisma write and the raw statement that name nickname, and not the load of email.
    const drop = all.find((f) => f.rule === 'drop_column')!.migration!
    expect(drop.readers.map((r) => [r.qualified_name, r.use])).toEqual([
      ['src/customers:nicknames', 'load'],
      ['src/customers:clearNickname', 'write'],
      ['src/customers:rawNicknames', 'raw_sql'],
    ])
    expect(drop.readers_total).toBe(3)
  }, 240000)
})
