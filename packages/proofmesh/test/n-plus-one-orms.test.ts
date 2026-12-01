import { describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool } from './helpers.js'
import { check } from '../src/core/schemas.js'

type Load = { qualified_name: string; orm: string; call: string; in_loop: boolean; unbounded: boolean }
type Site = { kind: string; verdict: string; qualified_name: string; static: { evidence: string; endpoint: string; call: string } | null }
type Finding = { rule: string; evidence?: string; symbol: { qualified_name: string } | null }
const last = (s: string) => s.split(/[:.]/).pop()

describe.each([
  ['ts-n-plus-one-prisma', 'prisma', ['totalsByCustomer', 'totalsOf', 'nightlyAudit'], ['list', 'nightlyAudit'],
    ['n_plus_one totalsByCustomer', 'n_plus_one totalsOf', 'unbounded_query list'], 'findUnique'],
  ['py-n-plus-one', 'sqlalchemy', ['totals_by_customer', 'totals_of', 'nightly_audit'], ['listing', 'nightly_audit'],
    ['n_plus_one totals_by_customer', 'n_plus_one totals_of', 'unbounded_query listing'], 'get'],
])('FR5100 to FR5105 N+1 and unbounded-query findings for Prisma and SQLAlchemy (fixtures/%s)', (fixture, orm, inLoop, unbounded, sites, onecall) => {
  it(`FR5100 FR5101 ${orm} loads in a loop or iteration are in_loop, and many rows with no take or limit are unbounded`, async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo(fixture))
    const env = tool(dataDir, 'get_orm_loads', {})
    expect(check('tools/get_orm_loads.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const loads = (env.data as unknown as { loads: Load[] }).loads.filter((l) => l.orm === orm)
    expect(loads.filter((l) => l.in_loop).map((l) => last(l.qualified_name)).sort()).toEqual([...inLoop].sort())
    expect(loads.filter((l) => l.unbounded).map((l) => last(l.qualified_name)).sort()).toEqual([...unbounded].sort())
    // page is bounded and outside any loop; ids_then_one (Python) queries in a for header, which runs once.
    const bounded = loads.filter((l) => ['page', 'ids_then_one'].includes(last(l.qualified_name)!))
    expect(bounded.length).toBeGreaterThan(0)
    expect(bounded.some((l) => l.in_loop || l.unbounded)).toBe(false)
  }, 180000)

  it('FR5102 FR5103 only code an endpoint reaches is a static site, marked inferred, and get_findings lists the same sites', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo(fixture))
    const env = tool(dataDir, 'get_query_observations', {})
    expect(check('tools/get_query_observations.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
    const patterns = (env.data as unknown as { patterns: Site[] }).patterns
    expect(patterns.map((s) => `${s.kind} ${last(s.qualified_name)}`)).toEqual(sites)
    expect(patterns.every((s) => s.verdict === 'static_only' && s.static!.evidence === 'inferred')).toBe(true)
    expect(patterns.find((s) => /^totals_?of$/i.test(last(s.qualified_name)!))!.static).toMatchObject({ call: onecall })
    const listed = (tool(dataDir, 'get_findings', {}).data.findings as Finding[]).filter((f) => ['n_plus_one', 'unbounded_query'].includes(f.rule))
    expect(listed.map((f) => `${f.rule} ${last(f.symbol!.qualified_name)} ${f.evidence}`)).toEqual(sites.map((s) => `${s} inferred`))
  }, 180000)
})

describe('FR5104 Entity Framework loads are the C# adapter\'s (FR6100 to FR6106)', () => {
  it('FR5104 a repository with no query over a DbSet has no Entity Framework load for get_orm_loads to list', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('cs-ef'))
    expect((tool(dataDir, 'get_orm_loads', {}).data as unknown as { loads: Load[] }).loads).toEqual([])
  }, 180000)
})
