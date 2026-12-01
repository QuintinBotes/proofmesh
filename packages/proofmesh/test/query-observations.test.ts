import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, indexedDataDir, ROOT, tmpDir, tool } from './helpers.js'
import { check } from '../src/core/schemas.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { readQueries } from '../src/observations/queries.js'
import { fingerprint, normalise } from '../src/observations/sql.js'

const sample = (name: string) => path.join(ROOT, 'fixtures', 'query-observations', name)
type Q = { fingerprint: string; source: string; calls: number; mean_ms: number; max_ms: number; p50_ms: number | null; p95_ms: number | null; stale: boolean; columns: string[]; site?: { qualified_name: string; evidence: string } }
type Site = { qualified_name: string; status: string; fingerprints: string[] }
type Table = { name: string; in_snapshot: boolean; queries: Q[]; observed_only: Q[]; sites: Site[] }
type Data = { imports: Array<{ source: string; queries: number }>; tables: Table[]; no_table: Q[] }

describe('FR2190 to FR2196 imported database query observations (fixtures/query-observations)', () => {
  let dataDir: string, repoId: string, repo: string
  const answer = (input: Record<string, unknown> = {}) => {
    const env = tool(dataDir, 'get_query_observations', input)
    expect(check('tools/get_query_observations.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    return { data: env.data as unknown as Data, limitations: env.limitations.join('\n') }
  }
  const importFile = (file: string, format: string, ...more: string[]) => cli(['--data-dir', dataDir, 'observe', 'import-queries', repoId, file, '--format', format, ...more])
  const table = (name: string) => answer().data.tables.find((t) => t.name === name)!
  beforeAll(async () => {
    repo = tmpDir()
    fs.cpSync(fixtureRepo('ts-orm-load'), repo, { recursive: true })
    ;({ dataDir, repoId } = await indexedDataDir(repo))
  }, 180000)

  it('FR2190 one statement has one fingerprint whatever its literals, case, quoting, spacing and source format', () => {
    expect(normalise('SELECT id FROM "product" WHERE stock = 1 AND sku IN (\'a\', \'b\') -- why\n')).toBe('select id from product where stock=? and sku in(?)')
    expect(fingerprint(normalise('select id from product where stock = $1'))).toBe(fingerprint(normalise('SELECT id  FROM product WHERE stock=42')))
    const spans = readQueries(sample('traces.json'), 'otlp-json'), stat = readQueries(sample('pg_stat_statements.json'), 'pg-stat-statements'), slow = readQueries(sample('slow.log'), 'slow-log')
    expect(spans.queries.find((q) => q.site === 'src/products.ts#inStockIds')).toMatchObject({ calls: 2, mean_ms: 20, max_ms: 30, p50_ms: 10, p95_ms: 30 })
    // Two spellings of one statement are one row, summed; the row the reader may not see is left out and counted.
    expect(stat.queries).toHaveLength(1)
    expect(stat).toMatchObject({ skipped: 1, queries: [{ calls: 15, total_ms: 75, min_ms: 0.5, max_ms: 12, p95_ms: null, tables: ['product'], columns: ['id', 'name'] }] })
    expect(slow.queries).toMatchObject([{ calls: 2, max_ms: 300, tables: ['product'], selected: null }])
    expect(slow.window).toEqual({ from: '2026-01-01T00:00:01.000Z', to: '2026-01-01T00:00:02.000Z' })
  })

  it('FR2191 an import is checked before anything is stored, and an import of the same source and window replaces the last', () => {
    const bad = path.join(tmpDir(), 'bad.json')
    fs.writeFileSync(bad, JSON.stringify([{ query: 'select 1', calls: -1, total_exec_time: 1 }]))
    const refused = importFile(bad, 'pg-stat-statements')
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('calls')
    expect(importFile(sample('slow.log'), 'otlp-json').status).not.toBe(0)
    expect(cli(['--data-dir', dataDir, 'observe', 'import-queries', repoId, sample('slow.log'), '--format', 'csv']).status).not.toBe(0)
    expect(answer().data.imports).toEqual([])
    const first = importFile(sample('traces.json'), 'otlp-json')
    expect(first.status, first.stderr).toBe(0)
    expect(first.stdout).toContain('4 query rows imported')
    expect(answer().data.imports).toMatchObject([{ source: 'traces', queries: 4 }])
    expect(importFile(sample('traces.json'), 'otlp-json').stdout).toContain('replacing 4')
    expect(answer().data.imports).toHaveLength(1)
    expect(cli(['--data-dir', dataDir, 'observe', 'list', repoId]).stdout).toContain('traces  2026-01-01T00:00:01.000Z to')
  })

  it('FR2192 FR2193 per table, the observed queries with counts and latency, each linked to the code that ran it by a span, its parent span or the shape of a static ORM load', () => {
    const { queries } = table('product')
    const by = (site: string) => queries.find((q) => q.site?.qualified_name.endsWith(site))!
    expect(by('inStockIds')).toMatchObject({ calls: 2, mean_ms: 20, max_ms: 30, p50_ms: 10, p95_ms: 30, source: 'traces', stale: false, site: { evidence: 'span' } })
    expect(by('names')).toMatchObject({ calls: 1, columns: ['name'], site: { evidence: 'parent_span' } })
    expect(by('prices')).toMatchObject({ calls: 1, columns: ['price'], site: { evidence: 'shape' } })
    expect(queries).toHaveLength(3)
  })

  it('FR2194 queries no code site was found for are observed_only, and code sites never observed are static_only, each said to be a limit of the window', () => {
    const { data, limitations } = answer()
    const orders = data.tables.find((t) => t.name === 'orders')!
    expect(orders).toMatchObject({ in_snapshot: false, queries: [], sites: [] })
    expect(orders.observed_only).toMatchObject([{ calls: 1, columns: ['id'] }])
    const sites = table('product').sites
    expect(sites.filter((s) => s.status === 'observed').map((s) => s.qualified_name.split('.').pop()).sort()).toEqual(['inStockIds', 'names', 'prices'])
    expect(sites.filter((s) => s.status === 'static_only').map((s) => s.qualified_name.split('.').pop())).toEqual(expect.arrayContaining(['skus', 'everything']))
    expect(limitations).toMatch(/observed_only queries have no code site/)
    expect(limitations).toMatch(/static_only sites are code that queries the table/)
    expect(limitations).toMatch(/not load derived from code/)
    expect(answer({ table: 'PRODUCT' }).data.tables.map((t) => t.name)).toEqual(['product'])
    expect(answer({ table: 'nope' }).limitations).toMatch(/No table named nope/)
  })

  it('FR2191 a pg_stat_statements export and a slow-query log add queries without a code site, and a CSV export reads like JSON', () => {
    const csv = path.join(tmpDir(), 'stat.csv')
    fs.writeFileSync(csv, 'query,calls,total_exec_time,min_exec_time,max_exec_time\n"SELECT id, name FROM product WHERE id = $1",4,8,1,3\n')
    expect(importFile(csv, 'pg-stat-statements', '--source', 'prod-stats').status).toBe(0)
    expect(importFile(sample('slow.log'), 'slow-log').status).toBe(0)
    const { queries, observed_only } = table('product')
    expect(observed_only.map((q) => [q.source, q.calls, q.p95_ms === null])).toEqual(expect.arrayContaining([['prod-stats', 4, true], ['slow', 2, false]]))
    expect(queries.every((q) => q.source === 'traces')).toBe(true)
    expect(answer().data.imports.map((i) => i.source).sort()).toEqual(['prod-stats', 'slow', 'traces'])
  })

  it('FR2195 a row whose code changed since the import is stale and leaves its site unobserved', async () => {
    fs.appendFileSync(path.join(repo, 'src', 'products.ts'), '\n// changed\n')
    await indexRepository(dataDir, repoId)
    const { queries, sites } = table('product')
    // A shape match is made against the snapshot asked, so only a site a span named can go stale.
    expect(queries.map((q) => [q.site?.evidence, q.stale]).sort()).toEqual([['parent_span', true], ['shape', false], ['span', true]])
    expect(sites.find((s) => s.qualified_name.endsWith('inStockIds'))!.status).toBe('stale')
    expect(answer().limitations).toMatch(/stale rows name code whose file changed/)
    expect(importFile(sample('traces.json'), 'otlp-json').stdout).toContain('replacing 4')
    expect(table('product').queries.every((q) => !q.stale)).toBe(true)
  })
})
