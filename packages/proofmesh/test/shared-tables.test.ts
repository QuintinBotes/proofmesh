import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { cli, ROOT, tmpDir, tool } from './helpers.js'

const run = (d: string, ...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const NAMES = ['orders-api', 'reports', 'warehouse']

/** fixtures/shared-tables: three repositories in one workspace, indexed and linked. */
function linkedWorkspace() {
  const d = tmpDir(), roots = NAMES.map((n) => { const r = tmpDir(`pm-st-${n}-`); fs.cpSync(path.join(ROOT, 'fixtures', 'shared-tables', n), r, { recursive: true }); return r })
  run(d, 'init')
  NAMES.forEach((n, i) => run(d, 'repo', 'add', roots[i]!, '--name', n))
  for (const r of roots) run(d, 'index', r)
  run(d, 'workspace', 'add', 'shop', ...roots)
  return { d, roots, link: () => /^link file (link_\w+) /.exec(run(d, 'workspace', 'link', 'shop'))![1]! }
}
type Site = { qualified_name: string; path: string; line: number; operation: string | null; role: string; basis: string; service: string | null }
type Repo = { repository: string; qualified_name: string; path: string; services: string[]; readers: Site[]; writers: Site[]; unclassified: Site[]; migrations: Site[] }
type Shared = { key: string; name: string; basis: string; identity: string; repositories: Repo[] }
const sites = (xs: Site[]) => xs.map((s) => `${s.qualified_name} ${s.operation}`)

describe('FR3800 FR3801 FR3802 FR3803 FR3804 FR3807 shared tables across the repositories of a linked workspace (#610)', () => {
  let ws: ReturnType<typeof linkedWorkspace>
  let shared: Shared[]
  let env: ReturnType<typeof tool>
  beforeAll(() => {
    ws = linkedWorkspace()
    ws.link()
    env = tool(ws.d, 'get_ecosystem', { workspace: 'shop', shared_tables: true })
    shared = (env.data as unknown as { shared_tables: Shared[] }).shared_tables
  }, 360000)

  it('FR3800 lists the tables two or more members reach, keyed by lower-cased qualified name, and none reached from one member', () => {
    expect(check('tools/get_ecosystem.data.schema.json', env.data)).toBeUndefined()
    expect(shared.map((t) => [t.key, t.repositories.map((r) => r.repository)])).toEqual([
      ['customer', ['orders-api', 'reports', 'warehouse']],
      ['invoices', ['orders-api', 'warehouse']],
      ['sales.orders', ['orders-api', 'reports', 'warehouse']],
    ])
  })

  it('FR3801 gives each repository its reader and writer sites from the operation the access names', () => {
    const orders = shared.find((t) => t.key === 'sales.orders')!
    const [api, reports, warehouse] = orders.repositories
    expect([sites(api!.readers), sites(api!.writers)]).toEqual([['src/orders:listOrders findMany'], ['src/orders:placeOrder create', 'src/orders:cancelOrder update']])
    expect([sites(reports!.readers), sites(reports!.writers)]).toEqual([['src/reports:revenue aggregate', 'src/reports:orderCount count'], []])
    expect([warehouse!.readers, warehouse!.writers, warehouse!.unclassified, warehouse!.path]).toEqual([[], [], [], 'db/schema.sql'])
    expect(api!.readers[0]).toMatchObject({ path: 'src/orders.ts', line: 5, basis: 'observed' })
  })

  it('FR3802 marks a row inferred when table identity rests on a bare name, another spelling or a convention, and observed for one schema-qualified, explicitly mapped name', () => {
    expect(shared.map((t) => [t.key, t.basis, t.identity])).toEqual([
      ['customer', 'inferred', 'convention_name'],
      ['invoices', 'inferred', 'bare_name'],
      ['sales.orders', 'observed', 'schema_qualified_name'],
    ])
  })

  it('FR3803 names each repository\'s owning services from the service identity map, by the directory a service covers', () => {
    const orders = shared.find((t) => t.key === 'sales.orders')!
    expect(orders.repositories.map((r) => [r.repository, r.services])).toEqual([['orders-api', ['service:shop/orders']], ['reports', ['service:shop/reports']], ['warehouse', ['service:shop/warehouse']]])
    expect(orders.repositories[0]!.writers.map((s) => s.service)).toEqual(['service:shop/orders', 'service:shop/orders'])
  })

  it('FR3804 filters by table name, bare or qualified without case, and says so when it is not asked for', () => {
    for (const table of ['orders', 'Sales.Orders']) {
      const r = tool(ws.d, 'get_ecosystem', { workspace: 'shop', table })
      expect((r.data as unknown as { shared_tables: Shared[] }).shared_tables.map((t) => t.key)).toEqual(['sales.orders'])
    }
    expect(tool(ws.d, 'get_ecosystem', { workspace: 'shop' }).data).not.toHaveProperty('shared_tables')
    expect(env.limitations.some((l) => l.startsWith('Shared tables are keyed by name'))).toBe(true)
  })

  it('FR3806 reaches an EF Core table through the code that reads its DbSet property, as an access whose direction the snapshot does not record', () => {
    const d = tmpDir(), shop = tmpDir('pm-st-shop-'), db = tmpDir('pm-st-db-')
    fs.cpSync(path.join(ROOT, 'fixtures', 'cs-reads', 'repo'), shop, { recursive: true })
    fs.writeFileSync(path.join(db, 'customers.sql'), 'CREATE TABLE customers (\n  id INT PRIMARY KEY\n);\n')
    run(d, 'init')
    run(d, 'repo', 'add', shop, '--name', 'shop'); run(d, 'repo', 'add', db, '--name', 'db')
    run(d, 'index', shop); run(d, 'index', db)
    run(d, 'workspace', 'add', 'two', shop, db); run(d, 'workspace', 'link', 'two')
    const [customers] = (tool(d, 'get_ecosystem', { workspace: 'two', table: 'Customers' }).data as unknown as { shared_tables: Shared[] }).shared_tables
    expect([customers!.key, customers!.basis, customers!.repositories.map((r) => r.repository)]).toEqual(['customers', 'inferred', ['db', 'shop']])
    const held = customers!.repositories.find((r) => r.repository === 'shop')!
    expect([held.readers, held.writers]).toEqual([[], []])
    expect(held.unclassified.length).toBeGreaterThan(0)
    expect(held.unclassified.every((s) => s.operation === null && s.role === 'unclassified')).toBe(true)
  })

  it('FR6207 lists the migration files that alter a shared table as sites of their own, one per file with its changes in order, matched by the table key', () => {
    const orders = shared.find((t) => t.key === 'sales.orders')!
    const [api, reports, warehouse] = orders.repositories
    expect([api!.migrations, reports!.migrations]).toEqual([[], []])
    expect(warehouse!.migrations.map((s) => [s.path, s.line, s.operation, s.role, s.basis, s.service])).toEqual([['db/migration/V2__order_note.sql', 1, 'add_column,create_index', 'migration', 'observed', 'service:shop/warehouse']])
    // A migration is no reader, writer or unclassified access of the table.
    expect([warehouse!.readers, warehouse!.writers, warehouse!.unclassified]).toEqual([[], [], []])
  })

  it('FR7106 an Alembic revision that creates and alters a shared table is a migration site found through its edges to the table symbol it declares (#659)', () => {
    const invoices = shared.find((t) => t.key === 'invoices')!
    const [api, warehouse] = invoices.repositories
    expect(api!.migrations).toEqual([])
    expect(warehouse!.migrations.map((s) => [s.path, s.line, s.operation, s.role, s.basis])).toEqual([['service/alembic/versions/7e1a_invoice_memo.py', 10, 'create_table,add_column', 'migration', 'observed']])
  })

  it('FR3805 is computed when the link file is sealed: linking again over the same snapshots is unchanged', () => {
    expect(run(ws.d, 'workspace', 'link', 'shop')).toMatch(/^link file link_\w+ unchanged /)
  })
})
