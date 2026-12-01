import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, indexedDataDir, ROOT, tmpDir, tool } from './helpers.js'
import { check } from '../src/core/schemas.js'
import { readQueries } from '../src/observations/queries.js'
import { commentSite, sqlcommenter, truncated } from '../src/observations/sql.js'

const sample = (name: string) => path.join(ROOT, 'fixtures', 'query-observations', name)
type Q = { statement: string; op: string; tables: string[]; calls: number; source: string; summary: string | null; procedure: string | null; tags: Record<string, string>; truncated: boolean; site?: { qualified_name: string; evidence: string } }
type Imp = { source: string; servers: string[]; dealloc: number | null; overflow: { calls: number; total_ms: number } | null }
type Data = { imports: Imp[]; tables: Array<{ name: string; queries: Q[]; observed_only: Q[] }>; no_table: Q[] }

describe('FR2205 to FR2209 database attributes, sqlcommenter tags and dropped statistics in query imports (fixtures/query-observations)', () => {
  let dataDir: string, repoId: string
  const answer = () => {
    const env = tool(dataDir, 'get_query_observations', {})
    expect(check('tools/get_query_observations.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    return { data: env.data as unknown as Data, limitations: env.limitations.join('\n') }
  }
  const importFile = (file: string, format: string, ...more: string[]) => {
    const r = cli(['--data-dir', dataDir, 'observe', 'import-queries', repoId, file, '--format', format, ...more])
    expect(r.status, r.stderr).toBe(0)
    return r
  }
  const all = () => answer().data.tables.flatMap((t) => [...t.queries, ...t.observed_only]).concat(answer().data.no_table)
  beforeAll(async () => {
    const repo = tmpDir()
    fs.cpSync(fixtureRepo('ts-orm-load'), repo, { recursive: true })
    ;({ dataDir, repoId } = await indexedDataDir(repo))
  }, 180000)

  it('FR2205 a span without query text is a query by its summary, stored procedure, operation and collection, and db.collection.name beats the table found by pattern', () => {
    const { queries, servers } = readQueries(sample('otel-db.json'), 'otlp-json')
    const by = (statement: string) => queries.find((q) => q.statement === statement)!
    expect(by('select product')).toMatchObject({ op: 'select', tables: ['product'], summary: 'select product', calls: 1, site: 'src/products.ts#names' })
    expect(by('call refresh_stock')).toMatchObject({ op: 'call', tables: [], procedure: 'refresh_stock' })
    // One table by pattern is replaced by the collection; several keep the list, the collection among them.
    expect(queries.find((q) => q.statement.startsWith('select p.id'))!.tables).toEqual(['orders', 'product'])
    expect(servers).toEqual(['replica-1.db.example.test:5432'])
  })

  it('FR2206 a trailing sqlcommenter comment names the code site and is stripped before fingerprinting; no SQL literal and no per-request tag is stored', () => {
    expect(sqlcommenter("select 1 /*controller='A%20B',action='go',traceparent='00-x',other='y'*/;")).toEqual({ controller: 'A B', action: 'go' })
    expect(sqlcommenter('select 1 /* a plain hint */')).toEqual({})
    expect(sqlcommenter("select 1 /*route='/x' extra text*/")).toEqual({})
    expect(commentSite({ route: '/p' })).toBe('/p')
    const { queries } = readQueries(sample('otel-db.json'), 'otlp-json')
    const row = queries.find((q) => q.tags.controller)!
    expect(row).toMatchObject({ statement: 'select price from product where sku=?', site: 'ProductService#prices', site_evidence: 'comment', tags: { controller: 'ProductService', action: 'prices', route: '/products/prices' } })
    expect(JSON.stringify(queries)).not.toMatch(/secret-sku|traceparent|aaaaaaaa/)
    // The comment is not part of the identity: the same statement without it is the same query.
    const plain = readQueries(sample('slow.log'), 'slow-log').queries[0]!
    expect(plain.site).toBeNull()
  })

  it('FR2206 FR2208 a comment site that names a method resolves to the code, and the window records the server it came from', () => {
    importFile(sample('otel-db.json'), 'otlp-json')
    const rows = all()
    expect(rows.find((q) => q.tags.controller)).toMatchObject({ site: { qualified_name: expect.stringMatching(/ProductService\.prices$/), evidence: 'comment' } })
    expect(answer().data.imports).toMatchObject([{ source: 'otel-db', servers: ['replica-1.db.example.test:5432'], dealloc: null, overflow: null }])
    // A person's --server names the server for a file that does not.
    importFile(sample('slow.log'), 'slow-log', '--server', 'primary')
    expect(answer().data.imports.find((i) => i.source === 'slow')!.servers).toEqual(['primary'])
  })

  it('FR2207 truncated text is flagged, and a source that dropped statements says a missing query may still have run', () => {
    expect(truncated("select id from t where a in ('x', 'y")).toBe(true)
    expect(truncated('select id from t where a in (1, 2, 3...')).toBe(true)
    expect(truncated('select id from t where a in (1, 2)')).toBe(false)
    const out = importFile(sample('pg_stat_statements_info.json'), 'pg-stat-statements')
    expect(out.stdout).toContain('7 pg_stat_statements entries evicted')
    expect(out.stdout).toContain('1 statement cut off')
    importFile(sample('mysql_digest.json'), 'mysql-digest')
    importFile(sample('traces.json'), 'otlp-json')
    const { data, limitations } = answer()
    expect(data.imports.find((i) => i.source === 'pg_stat_statements_info')).toMatchObject({ servers: ['replica-1'], dealloc: 7 })
    expect(data.imports.find((i) => i.source === 'mysql_digest')).toMatchObject({ servers: ['mysql-primary'], overflow: { calls: 250, total_ms: 500 } })
    expect(all().filter((q) => q.truncated).map((q) => q.source).sort()).toEqual(['mysql_digest', 'otel-db', 'pg_stat_statements_info'])
    expect(limitations).toMatch(/evicted 7 pg_stat_statements entries \(dealloc\)/)
    expect(limitations).toMatch(/counted 250 calls under no MySQL digest.*may have run/)
    expect(limitations).toMatch(/Truncated rows had their text cut off/)
    expect(limitations).toMatch(/Some imports record no server/)
  })

  it('FR2209 rows of one normalised text are one query whatever their queryid, and MySQL times are milliseconds with backticks read as plain names', () => {
    const pg = readQueries(sample('pg_stat_statements_info.json'), 'pg-stat-statements')
    expect(pg.queries).toHaveLength(2)
    expect(pg.queries.find((q) => q.tables[0] === 'product' && !q.truncated)).toMatchObject({ calls: 10, total_ms: 20, min_ms: 0.5, max_ms: 4, tags: {}, site: null })
    const my = readQueries(sample('mysql_digest.json'), 'mysql-digest')
    expect(my.queries.find((q) => !q.truncated)).toMatchObject({ statement: 'select id from product where stock > ?', tables: ['product'], calls: 10, total_ms: 50, max_ms: 12 })
    expect(my).toMatchObject({ overflow: { calls: 250, total_ms: 500 }, dealloc: null })
    const bad = path.join(tmpDir(), 'bad.json')
    fs.writeFileSync(bad, JSON.stringify({ dealloc: -1, rows: [] }))
    expect(() => readQueries(bad, 'pg-stat-statements')).toThrow(/dealloc/)
  })
})
