import fs from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, ROOT, tool } from './helpers.js'
import { check } from '../src/core/schemas.js'

// FR8630 to FR8637 are traced to this file in policy/traceability.json (FR8637 is the entries and the changelog line themselves). Expected answers are written by hand from fixtures/cs-linq2db (#801).
type Row = { qualified_name: string; orm: string; table: string | null; entity: string; call: string; inferred?: boolean }
type Load = Row & { select: string[] | null; loaded: string[]; used_in_query: string[]; returned: boolean; in_loop: boolean; unbounded: boolean }
type Write = Row & { kind: string; columns: string[]; saved: boolean }
type Table = { entities: Array<{ qualified_name: string; via: string }>; accessors: Array<{ qualified_name: string; readers: number }>; reach: Array<{ kind: string; qualified_name: string; basis: string }> }

const last = (qn: string) => qn.split('.').slice(-2).join('.')

describe('FR8630 FR8631 FR8632 FR8633 FR8635 get_orm_loads lists the linq2db sites the C# adapter reads (fixtures/cs-linq2db)', () => {
  let dataDir: string
  beforeAll(async () => { ({ dataDir } = await indexedDataDir(fixtureRepo('cs-linq2db'))) }, 240000)
  const ask = () => tool(dataDir, 'get_orm_loads', {})
  const loads = () => (ask().data as unknown as { loads: Load[] }).loads
  const writes = () => (ask().data as unknown as { writes: Write[] }).writes

  it('FR8631 a LINQ chain over GetTable<T>() or an ITable<T> member is a load, named by the columns [Column] gives', () => {
    expect(check('tools/get_orm_loads.data.schema.json', ask().data), JSON.stringify(ask().data)).toBeUndefined()
    const shop = loads().filter((l) => l.qualified_name.startsWith('Shop.'))
    expect(shop.map((l) => `${last(l.qualified_name)} ${l.call} ${l.entity} ${l.table} used=${l.used_in_query} unbounded=${l.unbounded} in_loop=${l.in_loop} returned=${l.returned}`)).toEqual([
      'Repo.All ToList Shop.Order orders used= unbounded=true in_loop=false returned=true',
      'Repo.Open ToListAsync Shop.Order orders used=customer_id unbounded=true in_loop=false returned=true',
      'Repo.Named FirstOrDefault Shop.Customer customers used=Name unbounded=false in_loop=false returned=true',
      'Repo.Each First Shop.Order orders used=Id unbounded=false in_loop=true returned=false',
      'Repo.Trail ToList Shop.Audit audit_log used= unbounded=true in_loop=false returned=true',
    ])
    expect(loads().every((l) => l.orm === 'linq2db')).toBe(true)
    // Plain has no [Table]: its Count is not listed.
    expect(loads().some((l) => l.entity === 'Shop.Plain')).toBe(false)
  })

  it('FR8630 [Table] and [Column] give the columns: a first argument or Name =, IsColumn = false and [NotColumn] leave one out, and a property with no [Column] is one only when the table asks for it', () => {
    const columns = (entity: string) => loads().find((l) => l.entity === entity && !l.select)?.loaded
    expect(columns('Shop.Order')).toEqual(['Id', 'customer_id', 'total_amount', 'Note'])
    expect(columns('Shop.Customer')).toEqual(['Id', 'Name'])
    expect(columns('Bare.Shipment')).toEqual(['Id', 'tracking_no'])
    // Audit: IsColumnAttributeRequired = false, so Id and Message are columns and [NotColumn] Scratch is not; Name = "customers" and a first argument both name a table.
    expect(columns('Shop.Audit')).toEqual(['Id', 'Message'])
  })

  it('FR8632 Insert, Set(..).Update(), Update(x => new ..), Delete and Value(..).Insert() are writes with the columns they set, saved because linq2db runs them at once', () => {
    expect(writes().filter((w) => w.qualified_name.startsWith('Shop.')).map((w) => `${last(w.qualified_name)} ${w.call} ${w.kind} ${w.table} [${w.columns}] saved=${w.saved}`)).toEqual([
      'Repo.Place Insert insert orders [customer_id,total_amount] saved=true',
      'Repo.Close Update update orders [Note] saved=true',
      'Repo.Reprice Update update orders [total_amount] saved=true',
      'Repo.Purge Delete delete orders [] saved=true',
      'Repo.Log Insert insert audit_log [Message] saved=true',
    ])
    expect(writes().every((w) => w.orm === 'linq2db')).toBe(true)
  })

  it('FR8633 without the package a [Table], an ITable<T> and a DataConnection call are matched by name beside a using of LinqToDB, and marked inferred', () => {
    const bare = <T extends Row>(rows: T[]) => rows.filter((r) => r.qualified_name.startsWith('Bare.'))
    expect(bare(loads()).map((l) => `${last(l.qualified_name)} ${l.call} ${l.table} inferred=${l.inferred}`)).toEqual(['ShipmentRepo.All ToList shipments inferred=true', 'ShipmentRepo.ViaCall ToList shipments inferred=true'])
    expect(bare(writes()).map((w) => `${last(w.qualified_name)} ${w.kind} [${w.columns}] inferred=${w.inferred}`)).toEqual(['ShipmentRepo.Add insert [tracking_no] inferred=true'])
    // With the stand-ins the package binds, so nothing in Shop is inferred.
    expect([...loads(), ...writes()].filter((r) => r.qualified_name.startsWith('Shop.')).every((r) => r.inferred === undefined)).toBe(true)
  })

  it('FR8635 a site on an entity with no [Table] is counted and not listed, and the limitations say what linq2db reading does not see', () => {
    const env = ask()
    expect(env.limitations.join(' ')).toMatch(/1 Entity Framework site names an entity with no table mapped/)
    expect(env.limitations.join(' ')).toMatch(/linq2db is read the way Entity Framework is[^]*FluentMappingBuilder/)
  })
})

describe('FR8634 get_table_reach lists linq2db readers and writers (fixtures/cs-linq2db)', () => {
  let dataDir: string
  beforeAll(async () => { ({ dataDir } = await indexedDataDir(fixtureRepo('cs-linq2db'))) }, 240000)
  const ask = (table: string) => (tool(dataDir, 'get_table_reach', { table }).data as unknown as { tables: Table[] }).tables[0]!
  const endpoints = (t: Table) => t.reach.filter((x) => x.kind === 'endpoint').map((x) => x.qualified_name).sort()

  it('FR8634 a table whose entity no ITable property wraps is reached through the methods that call GetTable<T>() on it', () => {
    const orders = ask('orders')
    expect(orders.entities.map((e) => [e.qualified_name, e.via])).toEqual([['Shop.Order', 'maps_to']])
    expect(orders.accessors).toEqual([])
    expect(endpoints(orders)).toEqual(['GET api/orders/all', 'POST api/orders/place', 'POST api/orders/purge'])
    expect(endpoints(ask('audit_log'))).toEqual(['POST api/audit/log'])
  })

  it('FR8634 an ITable<T> property of the connection is an accessor of the table, and its readers are counted', () => {
    const customers = ask('customers')
    expect(customers.accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Shop.ShopDb.Customers', 1]])
    expect(endpoints(customers)).toEqual(['GET api/customers/named'])
    // Without the package: the property, the GetTable<T>() call and db.Insert all read the table.
    expect(ask('shipments').accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Bare.BareDb.Shipments', 3]])
  })
})

describe('FR8636 the C# adapter is version 0.1.6 or later, so C# snapshots from before linq2db are analysed again', () => {
  it('FR8636 reports the version in its handshake', () => {
    const v = /const string AdapterVersion = "0\.1\.(\d+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))
    expect(Number(v?.[1])).toBeGreaterThanOrEqual(6)
  })
})
