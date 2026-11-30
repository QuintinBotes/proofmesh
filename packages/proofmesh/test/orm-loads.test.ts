import { beforeAll, describe, expect, it } from 'vitest'
import { expectedFor, fixtureRepo, indexedDataDir, tool } from './helpers.js'

const EXPECTED = expectedFor('ts-orm-load')
type Load = { symbol_id: string; path: string; qualified_name: string; entity: string; call: string; line: number; select: string[] | null; loaded: string[]; read: string[]; used_in_query: string[]; unread: string[]; returned: boolean; over_fetch: boolean; symbol_key?: string }

describe('FR2170 FR2171 FR2172 FR2173 FR2174 get_orm_loads: TypeORM columns loaded against properties read (fixtures/ts-orm-load)', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedDataDir(fixtureRepo('ts-orm-load')))
  }, 180000)
  const loads = (input: Record<string, unknown> = {}) => (tool(dataDir, 'get_orm_loads', input).data as { loads: Load[] }).loads

  it('FR2170 FR2171 each find, manager find and query builder on a mapped entity is a load; its columns are the decorated properties, not label, and a select narrows them', () => {
    const rows = loads().map(({ symbol_key, symbol_id, ...r }) => r)
    expect(rows).toEqual(EXPECTED.loads)
    expect(loads().every((r) => typeof r.symbol_key === 'string')).toBe(true)
  })

  it('FR2172 a wide entity loaded whole with only its id read is over-fetching, and a column used only in the where clause is not a read', () => {
    const r = loads().find((x) => x.qualified_name.endsWith('inStockIds'))!
    expect(r).toMatchObject({ select: null, read: ['id'], used_in_query: ['stock'], over_fetch: true })
    expect(r.unread).toEqual(['name', 'sku', 'description', 'price', 'stock', 'notes'])
  })

  it('FR2173 a result returned whole is not judged, and a load whose every column is read is not over-fetching', () => {
    expect(loads().find((x) => x.qualified_name.endsWith('findAll'))).toMatchObject({ returned: true, over_fetch: false })
    expect(loads().find((x) => x.qualified_name.endsWith('everything'))).toMatchObject({ unread: [], over_fetch: false })
  })

  it('FR2174 entity and path_prefix narrow the answer, and the answer says what it does not see', () => {
    expect(loads({ entity: 'src/product:Product' })).toHaveLength(EXPECTED.loads.length)
    expect(loads({ entity: 'src/product:Nope' })).toEqual([])
    expect(loads({ path_prefix: 'src/product.ts' })).toEqual([])
    expect(tool(dataDir, 'get_orm_loads', {}).limitations.join(' ')).toMatch(/matched from source by pattern/)
  })
})
