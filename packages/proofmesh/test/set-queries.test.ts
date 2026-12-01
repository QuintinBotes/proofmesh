import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { QuerySetData } from '../src/core/generated.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { LEAN, PROFILE, WORKSPACE_SCOPED } from '../src/query/tools.js'
import { fixtureRepo, tmpDir, tool } from './helpers.js'
import { mcpClient } from './mcp-client.js'

const NAMES = ['gateway', 'ledger', 'jobs']
const SYMBOLS = [{ name: 'guard', path: 'src/resilience.ts' }, { name: 'Safe', path: 'Rates.cs' }, { name: 'pull', path: 'sync.py' }]
let d: string
const ids: Record<string, string> = {}
const ask = (input: Record<string, unknown>) => tool(d, 'query_set', { workspace: 'mesh', ...input })
const data = (input: Record<string, unknown>) => ask(input).data as unknown as QuerySetData
const at = (rows: QuerySetData['rows'], repository: string, subject: string) => rows.find((r) => r.repository === repository && r.subject === subject)!

describe('FR3200 FR3201 FR3202 FR3203 FR3204 FR3205 FR3206 set-based queries', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    for (const name of NAMES) {
      const root = tmpDir(`pm-set-${name}-`)
      fs.cpSync(path.join(fixtureRepo('practices'), '..', name), root, { recursive: true })
      const c = Catalog.open(d); ids[name] = c.addRepository(root, name).id; c.addToWorkspace('mesh', [ids[name]], 'test'); c.close()
      await indexRepository(d, ids[name])
    }
  }, 300000)

  it('FR3200 asks every subject of every repository in one call, one row each with the single query\'s own counts, and a subject a repository lacks is not_found', () => {
    const answer = ask({ tool: 'analyze_impact', subjects: SYMBOLS })
    const { rows, totals } = answer.data as unknown as QuerySetData
    expect(rows.map((r) => [r.repository, r.subject, r.status])).toEqual([
      ['gateway', 'src/resilience.ts#guard', 'answered'], ['gateway', 'Rates.cs#Safe', 'not_found'], ['gateway', 'sync.py#pull', 'not_found'],
      ['jobs', 'src/resilience.ts#guard', 'not_found'], ['jobs', 'Rates.cs#Safe', 'not_found'], ['jobs', 'sync.py#pull', 'answered'],
      ['ledger', 'src/resilience.ts#guard', 'not_found'], ['ledger', 'Rates.cs#Safe', 'answered'], ['ledger', 'sync.py#pull', 'not_found'],
    ])
    expect(totals).toMatchObject({ pairs: 9, answered: 3, not_found: 6, not_reached: 0 })
    expect(answer.snapshot).toBeNull()
    expect(rows[1]!.message).toMatch(/Rates\.cs/)
    for (const r of rows.filter((x) => x.status === 'answered')) {
      const symbol = SYMBOLS.find((s) => r.subject === `${s.path}#${s.name}`)!
      const single = tool(d, 'analyze_impact', { repository_id: r.repository_id, subject_ids: [symbol] })
      expect(r.count).toBe((single.data.totals as { dependents: number }).dependents)
      expect(r.snapshot_id).toBe(single.snapshot!.id)
      // The drill is the call for the detail rows, and it repeats the same totals.
      expect(r.drill).toMatchObject({ tool: 'analyze_impact', input: { repository_id: r.repository_id, snapshot_id: r.snapshot_id } })
      expect(tool(d, r.drill!.tool, r.drill!.input as Record<string, unknown>).data).toEqual(single.data)
      expect(r.query_id).toMatch(/^q/)
    }
    expect(at(rows, 'gateway', 'src/resilience.ts#guard').count).toBeGreaterThan(0)
    expect(totals.count).toBe(rows.reduce((n, r) => n + (r.count ?? 0), 0))
  })

  it('FR3201 takes files and symbols for get_relationships and find_tests, passes the tool\'s own options through, and drills with a cursor where the tool pages', async () => {
    const files = [{ path: 'src/clients.ts' }, { path: 'Rates.cs' }]
    const rel = data({ tool: 'get_relationships', subjects: [{ name: 'getOrder', path: 'src/clients.ts' }, ...files], input: { direction: 'out', types: ['calls', 'imports'] } })
    for (const r of rel.rows.filter((x) => x.status === 'answered')) {
      const single = tool(d, r.drill!.tool, r.drill!.input as Record<string, unknown>)
      const t = single.data.totals as { in: number; out: number }
      expect(r.count).toBe(t.in + t.out)
      expect(r.counts).toMatchObject({ in: t.in, out: t.out })
    }
    expect(at(rel.rows, 'gateway', 'src/clients.ts#getOrder').status).toBe('answered')
    expect(at(rel.rows, 'ledger', 'Rates.cs').status).toBe('answered')
    // A page the single query cut continues from the row's cursor: a function called from three places, asked for one row at a time.
    const root = tmpDir('pm-set-hub-')
    fs.writeFileSync(path.join(root, 'hub.ts'), 'export function target() { return 1 }\nexport const a = () => target()\nexport const b = () => target()\nexport const c = () => target()\n')
    fs.writeFileSync(path.join(root, 'package.json'), '{}'); fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}')
    const hub = Catalog.open(d); const hubId = hub.addRepository(root, 'hub').id; hub.close(); await indexRepository(d, hubId)
    const cut = data({ tool: 'get_relationships', subjects: [{ name: 'target', path: 'hub.ts' }], input: { direction: 'in', limits: { max_rows: 1 } }, workspace: undefined, repository_ids: [hubId] }).rows[0]!
    expect(cut).toMatchObject({ count: 3, truncated: true, stop_reasons: ['max_rows'] })
    expect(cut.next_cursor).toEqual(expect.any(String))
    expect((tool(d, 'get_relationships', { ...(cut.drill!.input as object), cursor: cut.next_cursor }).data.relationships as unknown[]).length).toBe(1)
    const tests = data({ tool: 'find_tests', subjects: files })
    expect(tests.rows.filter((r) => r.status === 'answered').map((r) => [r.repository, r.counts])).toEqual([['gateway', expect.objectContaining({ tests: 0 })], ['ledger', expect.objectContaining({ tests: 0 })]])
  })

  it('FR3202 asks several practices across the workspace, each row the totals find_practice gives for that repository', () => {
    const { rows } = data({ tool: 'find_practice', subjects: ['circuit-breaker', 'retry'] })
    expect(rows).toHaveLength(6)
    for (const r of rows) {
      const single = tool(d, 'find_practice', { practice: r.subject, repository_id: r.repository_id }).data.totals as Record<string, number>
      expect(r.counts, `${r.repository} ${r.subject}`).toEqual({ sites: single.sites, covered: single.covered, uncovered: single.uncovered, unknown: single.unknown })
    }
    expect(at(rows, 'gateway', 'circuit-breaker').counts).toEqual({ sites: 2, covered: 1, uncovered: 1, unknown: 0 })
  })

  it('FR3203 refuses a malformed set whole, naming the subject, and both workspace and repository_ids', () => {
    expect(() => ask({ tool: 'analyze_impact', subjects: SYMBOLS, repository_ids: [ids.jobs] })).toThrow(/not both/)
    expect(() => ask({ tool: 'analyze_impact', subjects: SYMBOLS, input: { snapshot_id: null } })).toThrow(/input\.snapshot_id is chosen by query_set/)
    expect(() => ask({ tool: 'analyze_impact', subjects: ['nonsense'] })).toThrow(/for subject nonsense/)
    expect(() => ask({ tool: 'analyze_impact', subjects: SYMBOLS, input: { types: ['bogus'] } })).toThrow(/invalid analyze_impact input/)
    expect(() => ask({ tool: 'find_practice', subjects: [{ path: 'a' }] })).toThrow(/practice names/)
    expect(() => ask({ tool: 'analyze_impact', subjects: [] })).toThrow(/invalid input/)
    expect(data({ tool: 'analyze_impact', subjects: [SYMBOLS[2]], workspace: undefined, repository_ids: [ids.jobs] }).rows.map((r) => r.repository)).toEqual(['jobs'])
  })

  it('FR3204 holds max_rows and max_bytes on the set and says which pairs were not reached, with the totals counting every pair', () => {
    const cut = ask({ tool: 'analyze_impact', subjects: SYMBOLS, limits: { max_rows: 4 } })
    const cutData = cut.data as unknown as QuerySetData
    expect(cut.completion).toMatchObject({ truncated: true, stop_reasons: ['max_rows'] })
    expect(cutData.rows).toHaveLength(4)
    expect(cutData.totals).toMatchObject({ pairs: 9, not_reached: 5 })
    expect(cutData.not_reached).toEqual([{ repository_id: ids.jobs, subjects: ['Rates.cs#Safe', 'sync.py#pull'] }, { repository_id: ids.ledger, subjects: ['src/resilience.ts#guard', 'Rates.cs#Safe', 'sync.py#pull'] }])
    const budget = JSON.stringify(ask({ tool: 'analyze_impact', subjects: SYMBOLS })).length - 1500
    const tight = ask({ tool: 'analyze_impact', subjects: SYMBOLS, limits: { max_bytes: budget } })
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(budget)
    expect(tight.completion.stop_reasons).toContain('max_bytes')
    const tightData = tight.data as unknown as QuerySetData
    expect(tightData.rows.length + tightData.totals.not_reached).toBe(9)
    expect(tightData.totals.not_reached).toBeGreaterThan(0)
  })

  it('FR3205 says so for a repository with no snapshot and for a practice a repository cannot name, never as zero', () => {
    const c = Catalog.open(d); const bare = c.addRepository(tmpDir('pm-set-bare-'), 'bare').id; c.close()
    const none = ask({ tool: 'find_tests', subjects: ['sym_0'], workspace: undefined, repository_ids: [bare] })
    expect((none.data as unknown as QuerySetData).rows[0]).toMatchObject({ status: 'no_snapshot', repository: 'bare' })
    expect(none.limitations.join(' ')).toMatch(/bare has no published snapshot/)
    const unknown = data({ tool: 'find_practice', subjects: ['quorum'] })
    expect(unknown.rows.map((r) => r.status)).toEqual(['not_found', 'not_found', 'not_found'])
    expect(unknown.rows[0]!.message).toMatch(/bulkhead, circuit-breaker, idempotency, retry, timeout/)
  })

  it('FR3206 FR3200 is a read-only workspace tool in the extra profile, outside core, listed by list_queries and over MCP', async () => {
    expect([PROFILE.query_set, WORKSPACE_SCOPED.has('query_set'), LEAN.has('query_set')]).toEqual(['extra', true, false])
    const listed = (tool(d, 'list_queries', {}).data.tools as Array<{ name: string; profile: string; capability: string; workspace_scoped: boolean }>).find((t) => t.name === 'query_set')
    expect(listed).toMatchObject({ profile: 'extra', capability: 'read', workspace_scoped: true })
    const core = await mcpClient(d)
    const client = await mcpClient(d, '--tools', 'extra')
    try {
      expect((await core.listTools()).tools.map((t) => t.name)).not.toContain('query_set')
      const r = await client.callTool({ name: 'query_set', arguments: { tool: 'analyze_impact', subjects: SYMBOLS, workspace: 'mesh' } })
      expect(r.isError).toBeFalsy()
      expect((r.structuredContent as { data: QuerySetData }).data.totals).toMatchObject({ pairs: 9, answered: 3 })
    } finally { await client.close(); await core.close() }
  })
})
