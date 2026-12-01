import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool } from './helpers.js'

// FR7650, FR7652, FR7653 and FR7654 are traced to this file in policy/traceability.json (FR7654 is the entries themselves). Expected answers are written by hand from fixtures/cs-ef-set.
type Table = { reach: Array<{ kind: string; qualified_name: string; basis: string }>; accessors: Array<{ qualified_name: string; readers: number }> }
type Answer = { data: { tables: Table[] } }

describe('FR7650 FR7652 FR7653 a repository base that wraps Set<T>() gives the table readers and reach (fixtures/cs-ef-set, #709)', () => {
  let d: string
  beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-ef-set'))) }, 240000)
  const ask = (table: string) => (tool(d, 'get_table_reach', { table }) as unknown as Answer).data.tables[0]!
  const endpoints = (t: Table) => t.reach.filter((x) => x.kind === 'endpoint').map((x) => x.qualified_name).sort()

  it('FR7650 FR7652 reaches the table from the endpoints of a repository that calls Set<Widget>() to read and to write', () => {
    expect(endpoints(ask('Widgets'))).toEqual(['POST api/widgets/add', 'POST api/widgets/find'])
  })

  it('FR7652 counts the repository methods that call Set<Widget>() as readers of the DbSet property', () => {
    expect(ask('Widgets').accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Shop.Data.ShopDb.Widgets', 2]])
  })

  it('FR7652 counts a Set<T>() reader once beside a direct reader of the same table, and reaches both endpoints', () => {
    expect(ask('Sprockets').accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Shop.Data.ShopDb.Sprockets', 2]])
    expect(endpoints(ask('Sprockets'))).toEqual(['POST api/sprockets/count', 'POST api/sprockets/direct'])
  })

  it('FR7653 attributes nothing to a table whose only Set<T>() call is a generic repository own type parameter', () => {
    expect(ask('Gadgets').accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Shop.Data.ShopDb.Gadgets', 0]])
    expect(endpoints(ask('Gadgets'))).toEqual([])
  })
})
