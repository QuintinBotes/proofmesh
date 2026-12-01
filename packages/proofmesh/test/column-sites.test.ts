import { beforeAll, describe, expect, it } from 'vitest'
import { expectedFor, fixtureRepo, indexedDataDir, tool } from './helpers.js'

type Row = { symbol_id: string; symbol_key?: string; qualified_name: string; path: string; line: number }
type Load = Row & { orm: string; table: string | null; entity: string; call: string; select: string[] | null; loaded: string[]; read: string[]; used_in_query: string[]; unread: string[]; returned: boolean; over_fetch: boolean; reads_tracked: boolean }
type Write = Row & { orm: string; table: string | null; entity: string; call: string; kind: string; columns: string[] }
type Raw = Row & { api: string; op: string | null; tables: string[]; columns: Array<{ table: string | null; column: string; access: 'read' | 'write' }>; resolved: boolean; reason: string | null }
type Answer = { data: { loads: Load[]; writes: Write[]; raw_sql: Raw[]; unresolved_sql: number; entities: number }; limitations: string[] }

const strip = <T extends Row>({ symbol_id, symbol_key, ...r }: T) => r
const raws = (rows: Raw[]) => rows.map((r) => ({ ...strip(r), columns: r.columns.map((c) => `${c.table}.${c.column}:${c.access}`) }))

describe.each([
  ['ts-column-sites', 'Prisma and TypeORM'],
  ['py-column-sites', 'SQLAlchemy'],
])('FR4000 FR4001 FR4002 FR4003 FR4004 FR4005 FR4006 FR4007 get_orm_loads column sites: %s (%s)', (name) => {
  const EXPECTED = expectedFor(name)
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedDataDir(fixtureRepo(name)))
  }, 180000)
  const ask = (input: Record<string, unknown> = {}) => tool(dataDir, 'get_orm_loads', input) as unknown as Answer

  it('FR4000 FR4001 FR4004 loads name their table and the database column names, and do not judge reads they cannot see', () => {
    const rows = ask().data.loads.filter((l) => l.orm !== 'typeorm').map(strip)
    expect(rows).toEqual(EXPECTED.loads.filter((l: Load) => l.orm !== 'typeorm'))
    expect(rows.every((l) => !l.reads_tracked && !l.over_fetch && l.read.length === 0 && l.unread.length === 0)).toBe(true)
  })

  it('FR4002 FR4003 FR4004 writes list the columns an insert, update, upsert, save or assigned property names, and nothing else', () => {
    expect(ask().data.writes.map(strip)).toEqual(EXPECTED.writes)
  })

  it('FR4005 FR4006 raw SQL columns come from the parser, and a statement it cannot resolve is counted, not guessed', () => {
    const a = ask().data
    expect(raws(a.raw_sql)).toEqual(EXPECTED.raw_sql)
    expect(a.unresolved_sql).toBe(EXPECTED.unresolved_sql)
    expect(a.raw_sql.filter((r) => !r.resolved).every((r) => r.op === null && r.columns.length === 0 && (r.reason === 'dynamic' || r.reason === 'unparsed'))).toBe(true)
    expect(a.entities).toBe(EXPECTED.entities)
  })

  it('FR4007 entity narrows loads and writes, every row has a symbol_key, and the answer says what it does not see', () => {
    const first = ask().data.writes[0]!
    const narrowed = ask({ entity: first.entity }).data
    expect(narrowed.writes.length).toBeGreaterThan(0)
    expect(narrowed.writes.every((w) => w.entity === first.entity)).toBe(true)
    expect(ask({ entity: 'src/nope:Nope' }).data.writes).toEqual([])
    expect(ask({ path_prefix: 'nowhere/' }).data).toMatchObject({ loads: [], writes: [], raw_sql: [], unresolved_sql: 0 })
    const a = ask()
    expect([...a.data.loads, ...a.data.writes, ...a.data.raw_sql].every((r) => typeof r.symbol_key === 'string')).toBe(true)
    const said = a.limitations.join(' ')
    expect(said).toMatch(/matched from source by pattern/)
    expect(said).toMatch(/Entity Framework/)
    expect(said).toMatch(/reads_tracked false/)
    expect(said).toMatch(/unresolved_sql/)
  })
})

describe('FR4003 FR4004 TypeORM writes keep the judgement of FR2172 for loads (fixtures/ts-column-sites)', () => {
  it('FR4003 a property assigned before save is one assign write, and an object key handed to save is not an assignment', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('ts-column-sites'))
    const a = tool(dataDir, 'get_orm_loads', {}) as unknown as Answer
    const typeorm = a.data.writes.filter((w) => w.orm === 'typeorm')
    expect(typeorm.filter((w) => w.kind === 'assign').map((w) => [w.qualified_name.split('.').pop(), w.columns])).toEqual([['rename', ['email']]])
    expect(typeorm.find((w) => w.qualified_name.endsWith('.open'))).toMatchObject({ kind: 'save', columns: ['email', 'balance'] })
    expect(a.data.loads.filter((l) => l.orm === 'typeorm').every((l) => l.reads_tracked)).toBe(true)
  }, 180000)
})
