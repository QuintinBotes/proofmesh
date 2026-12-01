import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'
import { check } from '../src/core/schemas.js'

type Row = { symbol_id: string; qualified_name: string; line: number; orm: string; table: string | null; entity: string; call: string }
type Load = Row & { select: string[] | null; loaded: string[]; used_in_query: string[]; returned: boolean; reads_tracked: boolean; over_fetch: boolean; in_loop: boolean; unbounded: boolean }
type Write = Row & { kind: string; columns: string[]; saved: boolean; column_symbols: Array<{ column: string; symbol_id: string }> }
type Finding = { rule: string; evidence?: string; symbol: { qualified_name: string } | null }

const last = (qn: string) => qn.split('.').slice(-2).join('.')
const ORDER = ['Id', 'CustomerId', 'Status', 'total_amount', 'PlacedAt', 'Note'], CUSTOMER = ['Id', 'Name', 'Tier', 'Notes']

describe('FR6100 FR6101 FR6102 FR6103 FR6104 FR6105 FR6106 get_orm_loads lists Entity Framework Core sites the C# adapter reads (fixtures/cs-efcore-sites)', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedDataDir(fixtureRepo('cs-efcore-sites')))
  }, 180000)
  const ask = (input: Record<string, unknown> = {}) => tool(dataDir, 'get_orm_loads', input)
  const loads = () => (ask().data as unknown as { loads: Load[] }).loads

  it('FR6100 every LINQ chain over a DbSet, a repository IQueryable or query syntax that ends in a materialising call or a foreach is a load, with its selected and filtered columns', () => {
    expect(check('tools/get_orm_loads.data.schema.json', ask().data), JSON.stringify(ask().data)).toBeUndefined()
    const rows = loads().map((l) => `${last(l.qualified_name)} ${l.call} ${l.entity} select=${JSON.stringify(l.select)} used=${l.used_in_query.join(',')}`)
    expect(rows).toEqual([
      'Commands.Close FindAsync Shop.Order select=null used=',
      'Queries.Page ToListAsync Shop.Order select=null used=Status,PlacedAt',
      'Queries.Everything ToList Shop.Order select=null used=',
      'Queries.TotalsByCustomer SumAsync Shop.Order select=null used=CustomerId,total_amount',
      'Queries.CustomersOf First Shop.Customer select=null used=Id',
      'Queries.Notes ToList Shop.Order select=["Id","Note"] used=CustomerId',
      'Queries.BigTotals ToList Shop.Order select=["total_amount"] used=total_amount,PlacedAt',
      'Queries.Newest FirstOrDefaultAsync Shop.Order select=null used=Id',
      'Queries.HasOrders AnyAsync Shop.Order select=null used=CustomerId',
      'Queries.Recent ToList Shop.Order select=null used=Status',
      'Queries.Everyone ToListAsync Shop.Customer select=null used=',
      'Queries.CountOpen ToList Shop.Order select=null used=',
      'Queries.Buyers ToListAsync Shop.Customer select=null used=Id',
    ])
    // The columns are the scalar properties: a [NotMapped] property and a navigation are not, and [Column("total_amount")] names its column.
    expect(loads().every((l) => l.orm === 'efcore' && l.table === (l.entity === 'Shop.Order' ? 'Orders' : 'Customers'))).toBe(true)
    for (const l of loads().filter((x) => !x.select)) expect(l.loaded).toEqual(l.entity === 'Shop.Order' ? ORDER : CUSTOMER)
    expect(loads().find((l) => l.call === 'ToList' && l.qualified_name.endsWith('.Notes'))!.loaded).toEqual(['Id', 'Note'])
    // An entity's reads are not resolved for Entity Framework, so over_fetch is not judged.
    expect(loads().every((l) => !l.reads_tracked && !l.over_fetch)).toBe(true)
    // A list, and the lambda of a query over a DbSet (SQL, not a statement of its own), are not loads.
    expect(loads().some((l) => /\.Local$/.test(l.qualified_name))).toBe(false)
    expect(loads().filter((l) => l.qualified_name.endsWith('.Buyers'))).toHaveLength(1)
  })

  it('FR6101 in_loop marks a load in a foreach body or an iteration callback, unbounded a many-row load with no Take (also when a reassigned local takes one), and returned a result returned whole', () => {
    const by = (f: (l: Load) => boolean) => loads().filter(f).map((l) => last(l.qualified_name)).sort()
    expect(by((l) => l.in_loop)).toEqual(['Queries.CustomersOf', 'Queries.TotalsByCustomer'])
    expect(by((l) => l.unbounded)).toEqual(['Queries.BigTotals', 'Queries.CountOpen', 'Queries.Buyers', 'Queries.Everyone', 'Queries.Everything', 'Queries.Notes'].sort())
    expect(by((l) => l.returned)).toEqual(['Queries.Page', 'Queries.Everything', 'Queries.Notes', 'Queries.BigTotals', 'Queries.Newest', 'Queries.HasOrders', 'Queries.Recent', 'Queries.Everyone', 'Queries.Buyers'].sort())
  })

  it('FR6102 Add, Update, Remove, ExecuteUpdate and ExecuteDelete are writes with the columns code names, and a property assigned on a tracked entity before SaveChanges is an assign write', () => {
    const writes = (ask().data as unknown as { writes: Write[] }).writes
    expect(writes.map((w) => `${last(w.qualified_name)} ${w.call} ${w.kind} ${w.entity} [${w.columns}] saved=${w.saved}`)).toEqual([
      'Commands.Place Add insert Shop.Order [CustomerId,Status,total_amount,PlacedAt] saved=true',
      'Commands.Close SaveChanges assign Shop.Order [Status,Note] saved=true',
      'Commands.Cancel Remove delete Shop.Order [] saved=false',
      'Commands.Reprice ExecuteUpdateAsync update Shop.Order [total_amount] saved=true',
      'Commands.Purge ExecuteDeleteAsync delete Shop.Order [] saved=true',
      'Commands.Retier Update update Shop.Customer [Tier] saved=true',
    ])
    expect(writes.every((w) => w.orm === 'efcore')).toBe(true)
  })

  it('FR6103 a written column links to the column symbol a migration declares, and one it does not declare keeps its table and name only', () => {
    const writes = (ask().data as unknown as { writes: Write[] }).writes
    const place = writes.find((w) => w.qualified_name.endsWith('.Place'))!
    const names = (ids: Array<{ symbol_id: string }>) => withSnapshot(dataDir, (db) => ids.map((i) => (db.prepare('select qualified_name from symbol where id = ?').get(i.symbol_id) as { qualified_name: string }).qualified_name))
    expect(names(place.column_symbols)).toEqual(['Orders.CustomerId', 'Orders.Status', 'Orders.total_amount', 'Orders.PlacedAt'])
    // Note is a property of Order but no migration creates the column.
    expect(writes.find((w) => w.call === 'SaveChanges')!.column_symbols.map((c) => c.column)).toEqual(['Status'])
    expect(ask({ entity: 'Shop.Customer' }).data).toMatchObject({ loads: expect.any(Array), writes: [expect.objectContaining({ columns: ['Tier'] })] })
    expect(ask({ entity: 'Shop.Nope' }).data).toMatchObject({ loads: [], writes: [] })
    expect(ask({ path_prefix: 'src/Shop/Commands.cs' }).data).toMatchObject({ loads: [{ call: 'FindAsync' }] })
  })

  it('FR6104 FR6105 n_plus_one and unbounded_query findings list the Entity Framework loads an endpoint reaches, marked inferred, and the answer says what is not seen', () => {
    const findings = (tool(dataDir, 'get_findings', {}).data.findings as Finding[]).filter((f) => ['n_plus_one', 'unbounded_query'].includes(f.rule))
    expect(findings.map((f) => `${f.rule} ${last(f.symbol!.qualified_name)} ${f.evidence}`)).toEqual(['unbounded_query Queries.Everything inferred', 'n_plus_one Queries.TotalsByCustomer inferred'])
    const said = ask().limitations.join(' ')
    expect(said).toMatch(/Entity Framework/)
    expect(said).toMatch(/generic repository/)
  })
})

describe('FR6105 an index without the EF package still lists the sites of a DbSet matched by name, marked inferred, and counts the ones it cannot map (fixtures/cs-efcore-nopkg)', () => {
  it('FR6105 a DbSet on a *Context class maps its entity to the property name as a table, and a site on an entity with no table is counted in a limitation', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('cs-efcore-nopkg'))
    const env = tool(dataDir, 'get_orm_loads', {})
    expect(check('tools/get_orm_loads.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const { loads, writes } = env.data as unknown as { loads: Array<Load & { inferred?: boolean }>; writes: Array<Write & { inferred?: boolean }> }
    expect(loads.map((l) => `${last(l.qualified_name)} ${l.call} ${l.entity} ${l.table} inferred=${l.inferred} used=${l.used_in_query}`)).toEqual([
      'Service.Open ToListAsync Shop.Order Orders inferred=true used=Total',
      'Service.Rename FirstAsync Shop.Order Orders inferred=true used=Id',
    ])
    expect(writes.map((w) => `${last(w.qualified_name)} ${w.kind} [${w.columns}] inferred=${w.inferred}`)).toEqual(['Service.Rename assign [Note] inferred=true'])
    // Audit has no DbSet: its Add and its Set<Audit>() chain cannot be mapped to a table.
    expect(env.limitations.join(' ')).toMatch(/2 Entity Framework sites name an entity with no table mapped/)
  }, 180000)
})
