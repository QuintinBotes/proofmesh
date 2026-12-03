import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { analyzeImpact } from '../src/query/impact.js'
import { sqlalchemyFound } from '../src/query/column-sites.js'
import { membersUnder } from '../src/query/members.js'
import { ormLoads } from '../src/query/orm-loads.js'
import { loadPiiRules, piiColumns, piiReaders } from '../src/query/pii.js'
import { findTables } from '../src/query/table-reach.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { expectedFor, fixtureRepo, indexedDataDir, indexedRepo, tool, withSnapshot, withSteppedClock } from './helpers.js'

// #730, from a synthetic repository: a 200 KB literal, entities of many members. FR7839 is the trace of each behaviour below.
// A run of word characters as long as a base64 literal in a generated file: a regex that starts at each of its letters reads it quadratically.
const BLOB = 'A1b2C3d4'.repeat(25000)
const TYPEORM_D_TS = `declare module 'typeorm' {
  export function Entity(name?: string): (target: unknown) => void
  export function Column(): (target: object, key: string) => void
  export function PrimaryGeneratedColumn(): (target: object, key: string) => void
  export interface FindOptions<T> { select?: { [K in keyof T]?: boolean } | Array<keyof T>; where?: Partial<T> }
  export class Repository<T> { find(options?: FindOptions<T>): Promise<T[]> }
}
`
const PRODUCT = `import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm'

@Entity('product')
export class Product {
  @PrimaryGeneratedColumn() id!: number
  @Column() name!: string
  @Column() sku!: string
}
`
const timed = <T>(fn: () => T) => { const t = Date.now(); const value = fn(); return { value, ms: Date.now() - t } }

describe('FR7830 FR7831 get_orm_loads reads a file with a very long run of word characters in time that follows its size (#730)', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'tsconfig.json': '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true, "experimentalDecorators": true }, "include": ["src"] }',
      'src/typeorm.d.ts': TYPEORM_D_TS,
      'src/product.ts': PRODUCT,
      // The literal is outside every function, in the file text each function's repository-field search reads.
      'src/blob.ts': `import { Repository } from 'typeorm'\nimport { Product } from './product'\nexport const BLOB = '${BLOB}'\nexport class Names {\n  constructor(private readonly products: Repository<Product>) {}\n  async names() { return (await this.products.find({ select: { name: true } })).map((p) => p.name) }\n  async everything() { return (await this.products.find()).length }\n}\n`,
      // The literal is inside the function, before the call whose result is returned.
      'src/dump.ts': `import { Repository } from 'typeorm'\nimport { Product } from './product'\nexport class Dump {\n  constructor(private readonly products: Repository<Product>) {}\n  async all() {\n    const blob = '${BLOB}'\n    return this.products.find({ where: { sku: blob } })\n  }\n}\n`,
    }))
  }, 180000)
  const loads = (path_prefix: string) => timed(() => (tool(dataDir, 'get_orm_loads', { path_prefix }).data as { loads: Array<{ qualified_name: string; call: string; select: string[] | null; loaded: string[]; returned: boolean }> }).loads)

  it('FR7830 the repository fields of a file are found in a pass that reads each word once: a 200 KB literal outside the functions costs milliseconds, not minutes, and the loads are the same', () => {
    const { value, ms } = loads('src/blob.ts')
    expect(value.map(({ qualified_name, call, select, loaded }) => ({ qualified_name, call, select, loaded }))).toEqual([
      { qualified_name: 'src/blob:Names.names', call: 'find', select: ['name'], loaded: ['name'] },
      { qualified_name: 'src/blob:Names.everything', call: 'find', select: null, loaded: ['id', 'name', 'sku'] },
    ])
    expect(ms).toBeLessThan(15000)
  })

  it('FR7831 the receiver and the variable before a call are found without reading a long run of word characters from each of its letters: a literal in the function before a returned find', () => {
    const { value, ms } = loads('src/dump.ts')
    expect(value.map(({ qualified_name, returned }) => ({ qualified_name, returned }))).toEqual([{ qualified_name: 'src/dump:Dump.all', returned: true }])
    expect(ms).toBeLessThan(15000)
  })

  it('FR7831 the SQLAlchemy variable before a query is found the same way, and is still the assigned name', () => {
    const entity = { id: 'e', name: 'Order', qualified_name: 'shop:Order', orm: 'sqlalchemy' as const, table: 'orders', columns: [{ field: 'id', column: 'id' }] }
    const { value, ms } = timed(() => sqlalchemyFound(`blob = '${BLOB}'\nrows = session.execute(select(Order))\n`, new Map([['Order', entity]])))
    expect(value.map((f) => ({ kind: f.kind, call: f.call, variable: f.kind === 'load' ? f.variable : undefined }))).toEqual([{ kind: 'load', call: 'select', variable: 'rows' }])
    expect(ms).toBeLessThan(15000)
  })
})

describe('FR7832 FR7833 FR7834 FR7835 members through an index, files read once, the whole-snapshot ORM answer kept per open snapshot (#730)', () => {
  const E = expectedFor('ts-pii')
  let dataDir: string
  beforeAll(async () => { ({ dataDir } = await indexedDataDir(fixtureRepo('ts-pii'))) }, 180000)
  /** A store that counts the reads of each object. */
  const counting = () => {
    const store = new EvidenceStore(dataDir), reads = new Map<string, number>(), read = store.read.bind(store)
    store.read = (hash: string) => { reads.set(hash, (reads.get(hash) ?? 0) + 1); return read(hash) }
    return { store, most: () => Math.max(0, ...reads.values()) }
  }

  it('FR7832 an entity reads the members under its qualified name from an index: the order of the symbol table, ASCII case ignored, % and _ literal, other owners left out', () => {
    const db = new Database(':memory:')
    db.exec('create table symbol (id text, name text, qualified_name text, kind text, file_id text, start_byte int, end_byte int, start_line int)')
    const add = db.prepare('insert into symbol values (?, ?, ?, ?, ?, 0, 1, 1)')
    for (const [id, qn, kind] of [['a', 'Shop.Customer.Email', 'property'], ['b', 'Shop.CustomerX.Id', 'property'], ['c', 'shop.customer.Name', 'field'], ['d', 'Shop.Customer.Save', 'method'], ['e', 'Shop.Customer.Nested.Prop', 'property'], ['f', 'ShopxCustomer.Id', 'property'], ['g', 'Shop.Customer.Id', 'property']]) add.run(id, qn!.split('.').pop(), qn, kind, 'f1')
    expect(membersUnder(db, 'Shop.Customer').map((m) => m.id)).toEqual(['a', 'c', 'e', 'g'])
    expect(membersUnder(db, 'Shop_Customer')).toEqual([])
    expect(membersUnder(db, 'Nothing')).toEqual([])
    db.close()
  })

  it('FR7833 the tagged columns of a table read each file of its entity once, and are the columns of the fixture', () => {
    const { store, most } = counting()
    const columns = withSnapshot(dataDir, (db) => piiColumns(db, store, loadPiiRules(fixtureRepo('ts-pii'), 'ts-pii'), findTables(db, E.table)[0]!))
    expect(columns.map((c) => ({ column: c.column, tags: c.tags, basis: c.basis }))).toEqual(E.columns.map(({ column, tags, basis }: { column: string; tags: string[]; basis: string }) => ({ column, tags, basis })))
    expect(most()).toBe(1)
  })

  it('FR7833 the ORM answer reads each file once, however many functions it holds', () => {
    const { store, most } = counting()
    const r = withSnapshot(dataDir, (db) => ormLoads(db, store, { entity: 'nothing' }))
    expect(r.entities).toBeGreaterThan(0)
    expect(most()).toBe(1)
  })

  it('FR7834 the whole-snapshot ORM answer is computed once per open snapshot, a narrowed one is not kept, and one cut short by a deadline is not kept either', () => {
    const store = new EvidenceStore(dataDir)
    withSnapshot(dataDir, (db) => {
      const first = ormLoads(db, store, {})
      expect(ormLoads(db, store, {})).toBe(first)
      expect(ormLoads(db, store, { pathPrefix: 'src' })).not.toBe(first)
    })
    withSnapshot(dataDir, (db) => {
      const cut = ormLoads(db, store, { deadline: 0 })
      expect(cut.stopped).toBe(true)
      const full = ormLoads(db, store, {})
      expect(full.stopped).toBeUndefined()
      expect(full).not.toBe(cut)
      expect(ormLoads(db, store, {})).toBe(full)
    })
  })

  it('FR7835 the project and team tables of an impact walk are read once per open snapshot', () => {
    withSnapshot(dataDir, (db) => {
      const prepare = db.prepare.bind(db)
      let owned = 0
      db.prepare = ((sql: string) => { if (/owned_by/.test(sql)) owned++; return prepare(sql) }) as typeof db.prepare
      const id = db.prepare("select id from symbol where kind = 'class' limit 1").pluck().get() as string
      for (let i = 0; i < 3; i++) analyzeImpact(db, `scale-${dataDir}`, [id], ['calls'], 3, 100)
      expect(owned).toBe(1)
    })
  })
})

describe('FR7836 FR7837 FR7838 a deadline stops the ORM scan and the pii readers, and the answer names the stage (#730)', () => {
  const E = expectedFor('ts-pii')
  let dataDir: string, repoId: string
  beforeAll(async () => { ({ dataDir, repoId } = await indexedDataDir(fixtureRepo('ts-pii'))) }, 180000)

  it('FR7836 the ORM scan stops at the first function once the deadline has passed and says so', () => {
    const r = withSnapshot(dataDir, (db) => ormLoads(db, new EvidenceStore(dataDir), { deadline: 0 }))
    expect(r.stopped).toBe(true)
    expect(r.loads).toEqual([])
  })

  it('FR7837 the pii readers stop at the deadline in the stage they were in, and without one list the endpoints the fixture expects', () => {
    const catalog = Catalog.open(dataDir)
    try {
      const run = (deadline?: number) => withSnapshot(dataDir, (db) => {
        const store = new EvidenceStore(dataDir), table = findTables(db, E.table)[0]!
        const columns = piiColumns(db, store, loadPiiRules(fixtureRepo('ts-pii'), 'ts-pii'), table)
        return piiReaders(db, store, catalog, repoId, catalog.currentSnapshot(repoId)!.id, table, columns, 12, 1000, deadline)
      })
      const cut = run(0)
      expect(cut).toMatchObject({ stopped: 'static reads', horizon: true, readers: [] })
      const full = run()
      expect(full.stopped).toBeUndefined()
      expect(full.readers.filter((r) => r.access === 'read').map((r) => ({ endpoint: r.endpoint.qualified_name, column: r.column }))).toEqual(E.static_readers)
    } finally { catalog.close() }
  })

  it('FR7837 get_table_reach with a timeout of 1 ms says which stage stopped and reports the timeout', () => {
    const env = withSteppedClock(() => tool(dataDir, 'get_table_reach', { table: E.table, limits: { timeout_ms: 1 } }))
    expect(env.completion).toMatchObject({ timed_out: true, truncated: true })
    expect(env.completion.stop_reasons).toContain('timeout')
    expect(env.limitations.join('\n')).toMatch(/pii readers stopped at timeout_ms 1, in the stage named: users: static reads\./)
    expect(tool(dataDir, 'get_table_reach', { table: E.table }).limitations.join('\n')).not.toMatch(/pii readers stopped/)
  })

  it('FR7838 get_property_reads with a timeout of 1 ms says its scan of source files for query sites stopped', () => {
    const env = withSteppedClock(() => tool(dataDir, 'get_property_reads', { endpoint: 'GET users/contact', limits: { timeout_ms: 1 } }))
    expect(env.completion.stop_reasons).toContain('timeout')
    expect(env.limitations.join('\n')).toMatch(/scan of source files for Prisma, SQLAlchemy and TypeORM query sites stopped at timeout_ms 1/)
    expect(tool(dataDir, 'get_property_reads', { endpoint: 'GET users/contact' }).limitations.join('\n')).not.toMatch(/query sites stopped/)
  })
})
