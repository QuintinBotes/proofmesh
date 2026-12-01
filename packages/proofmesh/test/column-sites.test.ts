import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { expectedFor, fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

type Row = { symbol_id: string; symbol_key?: string; qualified_name: string; path: string; line: number }
type Load = Row & { orm: string; table: string | null; entity: string; call: string; select: string[] | null; loaded: string[]; read: string[]; used_in_query: string[]; unread: string[]; returned: boolean; over_fetch: boolean; reads_tracked: boolean }
type Write = Row & { orm: string; table: string | null; entity: string; call: string; kind: string; columns: string[]; column_symbols: Array<{ column: string; symbol_id: string; symbol_key?: string }> }
type Raw = Row & { api: string; op: string | null; tables: string[]; columns: Array<{ table: string | null; column: string; access: 'read' | 'write'; symbol_id?: string; symbol_key?: string }>; resolved: boolean; reason: string | null }
type Answer = { data: { loads: Load[]; writes: Write[]; raw_sql: Raw[]; unresolved_sql: number; entities: number }; limitations: string[] }

// The symbol of a read column is checked on its own (FR6903); the expected file keeps its column and via.
const strip = <T extends Row>({ symbol_id, symbol_key, ...r }: T) => {
  const { column_symbols, saved, column_reads, ...rest } = r as T & { column_symbols?: unknown; saved?: boolean; column_reads?: Array<{ column: string; via: string[] }> }
  return column_reads ? { ...rest, column_reads: column_reads.map(({ column, via }) => ({ column, via })) } : rest
}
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

describe('FR4004 a written column links to the column symbol a schema file declares, and is keyed by table and name when none does (fixtures/ts-column-sites, db/schema.sql)', () => {
  it('FR4004 writes list the declared columns with their symbols and leave an undeclared one out', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('ts-column-sites'))
    const a = tool(dataDir, 'get_orm_loads', {}) as unknown as Answer
    const linked = (name: string) => a.data.writes.find((w) => w.qualified_name.endsWith(name))!
    const names = (ids: Array<{ symbol_id: string }>) => withSnapshot(dataDir, (db) => ids.map((i) => (db.prepare('select qualified_name, kind from symbol where id = ?').get(i.symbol_id) as { qualified_name: string; kind: string })))
    expect(linked(':register').column_symbols.map((c) => c.column)).toEqual(['email', 'full_name'])
    expect(names(linked(':register').column_symbols)).toEqual([{ qualified_name: 'customers.email', kind: 'field' }, { qualified_name: 'customers.full_name', kind: 'field' }])
    expect(linked(':importOrders').columns).toEqual(['total', 'status', 'customer_id'])
    expect(linked(':importOrders').column_symbols.map((c) => c.column)).toEqual(['total'])
    expect(linked(':importOrders').column_symbols.every((c) => typeof c.symbol_key === 'string')).toBe(true)
    // A TypeORM entity whose table no file declares has no column symbols, only its table and names.
    expect(a.data.writes.filter((w) => w.table === 'account').every((w) => w.column_symbols.length === 0 && w.columns.length > 0)).toBe(true)
  }, 180000)

  it('FR4004 FR4005 a raw statement column carries its symbol_id where declared, and not where it is not', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('ts-column-sites'))
    const a = tool(dataDir, 'get_orm_loads', {}) as unknown as Answer
    const archive = a.data.raw_sql.find((r) => r.qualified_name.endsWith(':archive'))!
    expect(archive.columns.map((c) => `${c.table}.${c.column}:${typeof c.symbol_id === 'string'}`)).toEqual(['orders.id:true', 'orders.status:false'])
    const paid = a.data.raw_sql.find((r) => r.qualified_name.endsWith(':paid'))!
    expect(paid.columns.filter((c) => c.symbol_id).map((c) => `${c.table}.${c.column}`)).toEqual(['customers.email', 'customers.id', 'orders.id', 'orders.total'])
    expect(paid.columns.find((c) => c.table === 'orders' && c.column === 'customer_id')).not.toHaveProperty('symbol_id')
    expect(archive.columns.find((c) => c.symbol_id)).toHaveProperty('symbol_key')
  }, 180000)
})

type ColumnRead = { column: string; via: string[]; symbol_id?: string; symbol_key?: string }
type ReadLoad = Load & { all_columns: boolean; column_reads: ColumnRead[]; inferred?: boolean }
type Reached = { orm: string; entity: string; table: string | null; column: string; via: string[]; read_by: string[]; depth: number; inferred: boolean; symbol_id?: string; symbol_key?: string }
const readLoads = async (name: string) => {
  const { dataDir } = await indexedDataDir(fixtureRepo(name))
  return { dataDir, loads: (tool(dataDir, 'get_orm_loads', {}).data as unknown as { loads: ReadLoad[] }).loads }
}
const siteOf = (loads: ReadLoad[], fn: string, call?: string) => loads.filter((l) => l.qualified_name.endsWith(fn) && (!call || l.call === call))
const reads = (l: ReadLoad) => l.column_reads.map((c) => `${c.column}:${c.via.join('+')}`)
const linked = (l: ReadLoad) => l.column_reads.filter((c) => c.symbol_id && c.symbol_key).map((c) => c.column)

describe('FR6900 FR6901 FR6903 FR6904 Prisma column reads: select, include, where, orderBy and omit name the columns, no select reads every scalar field (fixtures/ts-column-sites)', () => {
  it('FR6900 FR6901 a select names its columns, a where and orderBy add theirs through AND, OR, NOT and arrays, and a load with no select is all_columns', async () => {
    const { loads } = await readLoads('ts-column-sites')
    expect(reads(siteOf(loads, ':emails')[0]!)).toEqual(['email:select'])
    expect(siteOf(loads, ':emails')[0]!.all_columns).toBe(false)
    const whole = siteOf(loads, ':nameOf')[0]!
    expect(whole.all_columns).toBe(true)
    expect(reads(whole)).toEqual(['id:all_columns+used_in_query', 'email:all_columns', 'full_name:all_columns', 'notes:all_columns'])
    const book = siteOf(loads, ':book', 'findMany')[0]!
    expect(book.all_columns).toBe(true)
    expect(book.used_in_query).toEqual(['email', 'full_name', 'notes'])
    expect(siteOf(loads, ':trimmed')[0]).toMatchObject({ all_columns: false, select: ['id', 'email', 'full_name'] })
  }, 180000)

  it('FR6900 an include or a nested select of a relation is its own load of the related model, with its own select and where', async () => {
    const { loads } = await readLoads('ts-column-sites')
    const nested = siteOf(loads, ':book', 'findMany.orders')[0]!
    expect(nested).toMatchObject({ orm: 'prisma', table: 'orders', entity: 'prisma/schema:Order', select: ['total'], all_columns: false, unbounded: false })
    expect(reads(nested)).toEqual(['total:select', 'status:used_in_query'])
  }, 180000)

  it('FR6903 a read column links to the column symbol a schema file declares, and is keyed by table and name where none does', async () => {
    const { dataDir, loads } = await readLoads('ts-column-sites')
    expect(check('tools/get_orm_loads.data.schema.json', tool(dataDir, 'get_orm_loads', {}).data), 'FR6906').toBeUndefined()
    expect(linked(siteOf(loads, ':nameOf')[0]!)).toEqual(['id', 'email', 'full_name', 'notes'])
    const nested = siteOf(loads, ':book', 'findMany.orders')[0]!
    expect(linked(nested)).toEqual(['total'])
    expect(nested.column_reads.find((c) => c.column === 'status')).not.toHaveProperty('symbol_id')
    const symbol = nested.column_reads.find((c) => c.symbol_id)!
    expect(withSnapshot(dataDir, (db) => db.prepare('select qualified_name, kind from symbol where id = ?').get(symbol.symbol_id))).toEqual({ qualified_name: 'orders.total', kind: 'field' })
  }, 180000)

  it('FR6904 a receiver matched only by a model name, in a file that never imports Prisma, is inferred', async () => {
    const { loads } = await readLoads('ts-column-sites')
    expect(siteOf(loads, 'lookup:names')[0]).toMatchObject({ inferred: true, select: ['full_name'], used_in_query: ['id'] })
    expect(loads.filter((l) => l.orm === 'prisma' && !l.qualified_name.startsWith('src/lookup')).some((l) => l.inferred)).toBe(false)
  }, 180000)
})

describe('FR6902 FR6903 FR6904 SQLAlchemy column reads: select, query, filter, order_by, load_only and defer (fixtures/py-column-sites)', () => {
  it('FR6902 select(Model.col), query(Model.col) and the clauses after it name the columns, and a whole-entity query is all_columns', async () => {
    const { loads } = await readLoads('py-column-sites')
    expect(reads(siteOf(loads, 'service:kinds')[0]!)).toEqual(['kind:select', 'id:used_in_query'])
    expect(reads(siteOf(loads, 'projections:counted')[0]!)).toEqual(['id:select', 'kind:used_in_query'])
    for (const fn of ['service:whole', 'service:one']) expect(siteOf(loads, fn)[0]).toMatchObject({ all_columns: true, select: null })
    expect(reads(siteOf(loads, 'service:whole')[0]!)).toEqual(['id:all_columns', 'kind:all_columns', 'memo:all_columns'])
  }, 180000)

  it('FR6902 load_only narrows the load to its columns, defer leaves one out, and neither counts as a filter', async () => {
    const { loads } = await readLoads('py-column-sites')
    expect(reads(siteOf(loads, 'projections:narrow')[0]!)).toEqual(['kind:select'])
    expect(siteOf(loads, 'projections:deferred')[0]).toMatchObject({ select: ['id', 'kind'], used_in_query: [], all_columns: false })
  }, 180000)

  it('FR6902 a select of columns of two mapped classes is a load of each', async () => {
    const { loads } = await readLoads('py-column-sites')
    const pair = siteOf(loads, 'projections:pair')
    expect(pair.map((l) => [l.entity.split(':').pop(), ...reads(l)])).toEqual([['Order', 'kind:select', 'memo:used_in_query'], ['RushOrder', 'id:select']])
  }, 180000)

  it('FR6903 a read column links to the column symbol DDL declares, and the undeclared one is keyed by table and name', async () => {
    const { loads } = await readLoads('py-column-sites')
    expect(linked(siteOf(loads, 'service:whole')[0]!)).toEqual(['id', 'kind'])
    expect(siteOf(loads, 'service:whole')[0]!.table).toBe('orders')
  }, 180000)

  it('FR6904 a session reached through an attribute in a file that never imports SQLAlchemy is inferred', async () => {
    const { loads } = await readLoads('py-column-sites')
    expect(siteOf(loads, 'orders:Orders.kinds')[0]).toMatchObject({ inferred: true, select: ['kind'] })
    expect(loads.filter((l) => !l.qualified_name.startsWith('store/orders')).some((l) => l.inferred)).toBe(false)
  }, 180000)
})

describe.each([
  ['ts-n-plus-one-prisma', 'prisma', 'totalsOf'],
  ['py-n-plus-one', 'sqlalchemy', 'totals_of'],
])('FR6905 get_property_reads lists the columns Prisma and SQLAlchemy queries read in the code an endpoint reaches (fixtures/%s)', (fixture, orm, fn) => {
  it('FR6905 an endpoint lists the columns of the queries it reaches, each with the function that reads them, and one it does not reach is absent', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo(fixture))
    const patterns = (tool(dataDir, 'get_query_observations', {}).data as unknown as { patterns: Array<{ qualified_name: string; static: { endpoint: string } }> }).patterns
    const endpoint = patterns.find((p) => p.qualified_name.endsWith(fn))!.static.endpoint
    const env = tool(dataDir, 'get_property_reads', { endpoint })
    expect(check('tools/get_property_reads.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const columns = (env.data as unknown as { column_reads: Reached[] }).column_reads
    expect(columns.length).toBeGreaterThan(0)
    expect(columns.every((c) => c.orm === orm && c.via.includes('all_columns') && c.read_by.some((r) => r.endsWith(fn)))).toBe(true)
    expect(columns.some((c) => c.read_by.some((r) => /nightly/i.test(r)))).toBe(false)
    expect(env.limitations.join(' ')).toMatch(/column_reads are the columns Prisma and SQLAlchemy queries read/)
    expect((tool(dataDir, 'get_property_reads', { endpoint: 'GET /nowhere' }).data as unknown as { column_reads: unknown[] }).column_reads).toEqual([])
  }, 180000)
})
