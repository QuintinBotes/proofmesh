import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool } from './helpers.js'

// FR5900 to FR5905 are traced to this file in policy/traceability.json. Expected answers are written by hand from fixtures/cs-table-nav.
type Row = { kind: string; qualified_name: string; depth: number; basis: string }
type Table = { qualified_name: string; reach: Row[]; accessors: Array<{ qualified_name: string; readers: number }>; horizon: boolean }
type Answer = { data: { tables: Table[]; stopped_by: string | null }; limitations: string[]; completion: { truncated: boolean; stop_reasons: string[]; next_cursor: string | null; total?: number } }

describe('FR5900 get_table_reach on C# EF code follows access to the DbSet, not references to the mapped entity (fixtures/cs-table-nav, #662)', () => {
  let d: string
  beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-table-nav'))) }, 240000)
  const ask = (table: string, extra: Record<string, unknown> = {}) => tool(d, 'get_table_reach', { table, ...extra }) as unknown as Answer
  const endpoints = (r: Answer) => r.data.tables[0]!.reach.filter((x) => x.kind === 'endpoint').map((x) => x.qualified_name).sort()

  it('reaches the table through the component that owns the DbSet and through LINQ over it, and not through code that builds or inspects the entity, or loads the owner it navigates from', () => {
    expect(endpoints(ask('Groups'))).toEqual(['POST api/groups/add', 'POST api/groups/list', 'POST api/groups/remove'])
  })

  it('reaches the Owners table by its own DbSet, including the endpoint that walks the navigation from a loaded owner', () => {
    expect(endpoints(ask('Owners'))).toEqual(['POST api/payments/count', 'POST api/payments/get'])
  })

  it('counts the code that references each DbSet property as its readers', () => {
    expect(ask('Groups').data.tables[0]!.accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Clinic.Data.ClinicContext.Groups', 3]])
    expect(ask('Owners').data.tables[0]!.accessors.map((a) => [a.qualified_name, a.readers])).toEqual([['Clinic.Data.ClinicContext.Owners', 2]])
  })
})

describe('FR5901 FR5902 FR5903 get_table_reach pages its reach rows and says what ended the answer (fixtures/cs-table-nav, #662)', () => {
  let d: string
  beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-table-nav'))) }, 240000)
  const ask = (extra: Record<string, unknown>) => tool(d, 'get_table_reach', { table: 'Groups', ...extra }) as unknown as Answer
  const names = (r: Answer) => r.data.tables[0]!.reach.map((x) => x.qualified_name)

  it('cuts a page at max_rows with a cursor, stopped_by max_rows and truncated, and the pages together are the whole reach once each', () => {
    const whole = names(ask({}))
    expect(whole).toHaveLength(3)
    const first = ask({ limits: { max_rows: 2 } })
    expect(names(first)).toEqual(whole.slice(0, 2))
    expect(first.data.stopped_by).toBe('max_rows')
    expect(first.completion).toMatchObject({ truncated: true, stop_reasons: ['max_rows'], total: 3 })
    expect(first.completion.next_cursor).toEqual(expect.any(String))
    expect(first.data.tables[0]!.horizon).toBe(false)
    expect(first.limitations.join(' ')).not.toMatch(/lower bound/)
    const second = ask({ limits: { max_rows: 2 }, cursor: first.completion.next_cursor })
    expect(names(second)).toEqual(whole.slice(2))
    expect(second.data.stopped_by).toBeNull()
    expect(second.completion).toMatchObject({ truncated: false, stop_reasons: [], next_cursor: null })
  })

  it('says max_depth, with no cursor, when the depth limit and not the rows ended the search, and calls the reach a lower bound only then', () => {
    const r = ask({ limits: { max_depth: 2 } })
    expect(r.data.stopped_by).toBe('max_depth')
    expect(r.completion).toMatchObject({ truncated: true, stop_reasons: ['max_depth'], next_cursor: null })
    expect(r.data.tables[0]!.horizon).toBe(true)
    expect(r.limitations).toContain('A limit stopped the search; the reach is a lower bound.')
  })

  it('refuses a cursor from another query', () => {
    const first = ask({ limits: { max_rows: 2 } })
    expect(() => tool(d, 'get_table_reach', { table: 'Owners', limits: { max_rows: 2 }, cursor: first.completion.next_cursor })).toThrow()
  })
})

describe('FR5904 get_table_reach claims a lower bound only when every row is observed (fixtures/cs-component-property, #641 #662)', () => {
  let d: string
  beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-component-property'))) }, 240000)

  it('says an inferred row may not reach the table, so the reach is a lower bound for its observed rows only', () => {
    const r = tool(d, 'get_table_reach', { table: 'Invoices' }) as unknown as Answer
    expect(r.data.tables[0]!.reach.some((x) => x.basis === 'inferred')).toBe(true)
    expect(r.limitations.some((l) => l.startsWith('Rows with basis inferred rest on a name match') && l.includes('lower bound only for its observed rows'))).toBe(true)
    const nav = tool(d, 'get_table_reach', { table: 'Invoices', limits: { max_depth: 3 } }) as unknown as Answer
    expect(nav.limitations).not.toContain('A limit stopped the search; the reach is a lower bound.')
    expect(nav.limitations).toContain('A limit stopped the search, so the reach is incomplete.')
  })
})
