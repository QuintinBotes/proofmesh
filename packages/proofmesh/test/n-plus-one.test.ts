import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, indexedDataDir, ROOT, tool } from './helpers.js'
import { check } from '../src/core/schemas.js'
import { readQueries } from '../src/observations/queries.js'

const traces = path.join(ROOT, 'fixtures', 'ts-n-plus-one', 'traces.json')
type Site = { kind: string; verdict: string; qualified_name: string; static: { evidence: string; endpoint: string; call: string } | null; observed: { runs: number; max_run: number } | null }
type Finding = { import: string; rule: string; evidence?: string; verdict?: string; qualified_name?: string; symbol: { qualified_name: string } | null }

describe('FR4100 to FR4109 N+1 and unbounded-query findings, static and observed (fixtures/ts-n-plus-one)', () => {
  let dataDir: string, repoId: string
  const patterns = () => {
    const env = tool(dataDir, 'get_query_observations', {})
    expect(check('tools/get_query_observations.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    return { sites: (env.data as unknown as { patterns: Site[] }).patterns, limitations: env.limitations.join('\n') }
  }
  const findings = () => {
    const env = tool(dataDir, 'get_findings', {})
    expect(check('tools/get_findings.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    return (env.data as unknown as { findings: Finding[]; total: number }).findings.filter((f) => ['n_plus_one', 'unbounded_query'].includes(f.rule))
  }
  const BOTH = ['n_plus_one totalsByCustomer both', 'unbounded_query totalsByCustomer static_only', 'n_plus_one totalsOf static_only', 'unbounded_query list static_only']
  const row = (s: Site) => `${s.kind} ${s.qualified_name.split(/[:.]/).pop()} ${s.verdict}`
  beforeAll(async () => {
    ;({ dataDir, repoId } = await indexedDataDir(fixtureRepo('ts-n-plus-one')))
  }, 180000)

  it('FR4100 FR4101 FR4102 a load in a loop or iteration callback, or a find with no take, on a path from an endpoint is a static finding marked inferred', () => {
    const { sites } = patterns()
    expect(sites.map(row)).toEqual(['n_plus_one totalsByCustomer static_only', 'unbounded_query totalsByCustomer static_only', 'n_plus_one totalsOf static_only', 'unbounded_query list static_only'])
    // page is bounded by take, nightlyAudit is reached by no endpoint, and one is no loop on its own. A find in a loop with no take is both patterns.
    expect(sites.every((s) => s.static!.evidence === 'inferred' && s.observed === null)).toBe(true)
    expect(sites.find((s) => s.qualified_name.endsWith('totalsOf'))!.static).toMatchObject({ call: 'findOneBy', endpoint: 'GET orders/totals-of' })
    expect(tool(dataDir, 'get_orm_loads', {}).data.loads).toSatisfy((l: Array<{ qualified_name: string; in_loop: boolean; unbounded: boolean }>) => l.find((x) => x.qualified_name.endsWith('nightlyAudit'))!.in_loop && l.find((x) => x.qualified_name.endsWith('page'))!.unbounded === false)
  })

  it('FR4103 FR4104 a run of five or more sequential similar spans under one parent is counted on the query; four, or parallel spans, are not', () => {
    const { queries } = readQueries(traces, 'otlp-json')
    const by = (site: string) => queries.filter((q) => q.site === site)
    expect(by('src/orders.service.ts#totalsByCustomer').map((q) => q.repeats)).toEqual([{ runs: 1, max_run: 6 }])
    expect(by('src/report.ts#build').map((q) => q.repeats)).toEqual([{ runs: 1, max_run: 7 }])
    expect(by('src/orders.service.ts#page').map((q) => q.repeats)).toEqual([undefined])
    expect(by('src/orders.service.ts#totalsOf').map((q) => q.repeats)).toEqual([undefined])
    expect(check('observations/queries.0.1.schema.json', (({ skipped: _, ...stored }) => stored)(readQueries(traces, 'otlp-json')))).toBeUndefined()
  })

  it('FR4105 FR4106 get_query_observations gives a verdict per site: static only, observed only or both; get_findings lists the same sites as findings', () => {
    const r = cli(['--data-dir', dataDir, 'observe', 'import-queries', repoId, traces, '--format', 'otlp-json'])
    expect(r.status, r.stderr).toBe(0)
    const { sites, limitations } = patterns()
    expect(sites.map(row)).toEqual([...BOTH, 'n_plus_one build observed_only'])
    expect(sites.find((s) => s.verdict === 'both')).toMatchObject({ static: { evidence: 'inferred' }, observed: { runs: 1, max_run: 6 } })
    expect(sites.find((s) => s.verdict === 'observed_only')).toMatchObject({ static: null, observed: { max_run: 7 } })
    const listed = findings()
    expect(listed.map((f) => `${f.rule} ${f.symbol!.qualified_name.split(/[:.]/).pop()} ${f.verdict} ${f.evidence}`)).toEqual([
      'n_plus_one totalsByCustomer both inferred', 'unbounded_query totalsByCustomer static_only inferred', 'n_plus_one totalsOf static_only inferred', 'unbounded_query list static_only inferred', 'n_plus_one build observed_only observed',
    ])
    expect(limitations).toMatch(/five or more sequential spans/)
  })

  it('FR4107 get_findings narrows to a path and says the findings are Proofmesh\'s own, inferred from source', () => {
    const env = tool(dataDir, 'get_findings', { paths: ['src/report.ts'] })
    expect((env.data.findings as Finding[]).map((f) => f.rule)).toEqual(['n_plus_one'])
    expect(env.limitations.join(' ')).toMatch(/Proofmesh's own, not SARIF/)
  })

  it('FR4108 a repository with no ORM loads and no repeated spans has no pattern findings', async () => {
    const other = await indexedDataDir(fixtureRepo('ts-invoicing'))
    expect((tool(other.dataDir, 'get_query_observations', {}).data as unknown as { patterns: Site[] }).patterns).toEqual([])
    expect((tool(other.dataDir, 'get_findings', {}).data.findings as Finding[]).filter((f) => ['n_plus_one', 'unbounded_query'].includes(f.rule))).toEqual([])
  })
})
