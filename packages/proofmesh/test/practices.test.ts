import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { ProofmeshError } from '../src/core/errors.js'
import type { FindPracticeData } from '../src/core/generated.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { LEAN, PROFILE, WORKSPACE_SCOPED } from '../src/query/tools.js'
import { expectedFor, fixtureRepo, tmpDir, tool } from './helpers.js'
import { mcpClient } from './mcp-client.js'

const NAMES = ['gateway', 'ledger', 'jobs']
let d: string
const ids: Record<string, string> = {}
const roots: Record<string, string> = {}
const ask = (input: Record<string, unknown>) => tool(d, 'find_practice', Object.fromEntries(Object.entries({ workspace: 'mesh', ...input }).filter(([, v]) => v !== undefined)))
const data = (input: Record<string, unknown>) => ask(input).data as unknown as FindPracticeData
const rows = (input: Record<string, unknown>) => data(input).repositories.flatMap((r) => r.sites.map((s) => [r.name, s.path, s.line, s.coverage, s.basis, s.covered_by?.within ?? null]))

describe('FR2500 FR2501 FR2502 FR2503 FR2504 FR2505 FR2506 practice queries', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    for (const name of NAMES) {
      roots[name] = tmpDir(`pm-practice-${name}-`)
      fs.cpSync(path.join(fixtureRepo('practices'), '..', name), roots[name], { recursive: true })
      const c = Catalog.open(d); ids[name] = c.addRepository(roots[name], name).id; c.addToWorkspace('mesh', [ids[name]], 'test'); c.close()
      await indexRepository(d, ids[name])
    }
  }, 300000)

  it('FR2500 FR2502 lists each repository\'s sites with coverage and file:line evidence, and totals, as the hand-reviewed fixture declares', () => {
    const expected = expectedFor('practices') as Record<string, unknown[]>
    for (const practice of ['circuit-breaker', 'retry']) expect(rows({ practice }), practice).toEqual(expected[practice])
    const cb = data({ practice: 'circuit-breaker' })
    expect(cb.totals).toEqual({ sites: 6, covered: 2, uncovered: 2, unknown: 2, covered_inferred: 1 })
    expect(cb.repositories.map((r) => [r.name, r.definition.source, r.status])).toEqual([['gateway', 'repository', 'checked'], ['jobs', 'starter', 'checked'], ['ledger', 'starter', 'checked']])
    // The uncovered site comes first, and its evidence reads back to the line.
    const gateway = cb.repositories[0]!
    expect(tool(d, 'read_evidence', { repository_id: ids.gateway, evidence_ids: [gateway.sites[0]!.evidence_id] }).data.evidence).toMatchObject([{ path: 'src/clients.ts', start_line: 8 }])
    expect(gateway.sites[1]!.covered_by).toMatchObject({ pattern: 'guard wrapper', within: 'symbol', basis: 'observed', path: 'src/clients.ts', line: 4 })
  })

  it('FR2503 never reports a name-only match as observed, and a site it cannot see is unknown, not uncovered', () => {
    const jobs = data({ practice: 'circuit-breaker' }).repositories[1]!
    expect(jobs.sites.map((s) => [s.coverage, s.basis])).toEqual([['unknown', 'inferred'], ['unknown', 'inferred']])
    expect(jobs.sites[0]!.reason).toMatch(/name only/)
    // A breaker matched by an unresolved name covers inferred, never observed.
    expect(data({ practice: 'circuit-breaker' }).repositories[2]!.sites[1]).toMatchObject({ coverage: 'covered', basis: 'inferred', covered_by: { basis: 'inferred' } })
    // A timeout or key passed as an argument is not read, so no site is uncovered.
    for (const practice of ['timeout', 'idempotency']) {
      const answer = data({ practice })
      expect(answer.totals.uncovered, practice).toBe(0)
      expect(answer.totals.unknown, practice).toBeGreaterThan(0)
    }
  })

  it('FR2501 reads a repository\'s own .proofmesh/practices.yaml over the starter of the same name, and refuses a definition that breaks its schema', () => {
    expect(data({ practice: 'retry' }).repositories[0]!.definition.source).toBe('starter')
    const file = path.join(roots.gateway!, '.proofmesh/practices.yaml'), original = fs.readFileSync(file, 'utf8')
    try {
      fs.writeFileSync(file, original.replace('within: symbol', 'within: nowhere'))
      expect(() => ask({ practice: 'retry' })).toThrow(/gateway: \.proofmesh\/practices\.yaml: \/practices\/0\/covered_by\/0\/within/)
      fs.writeFileSync(file, 'schema_version: "0.1"\npractices: [')
      expect(() => ask({ practice: 'retry' })).toThrow(/practices\.yaml/)
    } finally { fs.writeFileSync(file, original) }
    expect(data({ practice: 'circuit-breaker' }).totals.sites).toBe(6)
  })

  it('FR2504 FR2505 names what it can answer for an unknown practice, scopes by workspace, repository or all, and holds the limits', () => {
    let err: ProofmeshError | undefined
    try { ask({ practice: 'quorum' }) } catch (e) { err = e as ProofmeshError }
    expect(err).toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('bulkhead, circuit-breaker, idempotency, retry, timeout') })
    expect(() => ask({ practice: 'retry', repository_id: ids.jobs })).toThrow(/not both/)
    expect(data({ practice: 'retry', workspace: undefined, repository_id: ids.jobs }).repositories.map((r) => r.name)).toEqual(['jobs'])
    expect(data({ practice: 'retry', workspace: undefined }).repositories).toHaveLength(3)
    // max_rows cuts the listing, uncovered first, while the totals count every site.
    const cut = ask({ practice: 'circuit-breaker', limits: { max_rows: 1 } })
    expect(cut.completion).toMatchObject({ truncated: true, stop_reasons: ['max_rows'] })
    const cutData = cut.data as unknown as FindPracticeData
    expect(cutData.totals.sites).toBe(6)
    expect(cutData.repositories.map((r) => [r.sites.length, r.sites_omitted])).toEqual([[1, 1], [1, 1], [1, 1]])
    expect(cutData.repositories[0]!.sites[0]!.coverage).toBe('uncovered')
    const budget = JSON.stringify(ask({ practice: 'retry' })).length - 600
    const tight = ask({ practice: 'retry', limits: { max_bytes: budget } })
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(budget)
    expect(tight.completion.stop_reasons).toContain('max_bytes')
  })

  it('FR2500 says so for a repository with no snapshot', () => {
    const c = Catalog.open(d); const bare = c.addRepository(tmpDir('pm-practice-bare-'), 'bare').id; c.close()
    const row = data({ practice: 'retry', workspace: undefined, repository_id: bare }).repositories[0]!
    expect(row).toMatchObject({ status: 'no_snapshot', snapshot_id: null, totals: { sites: 0 } })
    expect(ask({ practice: 'retry', workspace: undefined, repository_id: bare }).limitations.join(' ')).toMatch(/bare has no published snapshot/)
  })

  it('FR2506 FR2500 is a read-only workspace tool in the extra profile, listed by list_queries and over MCP', async () => {
    expect([PROFILE.find_practice, WORKSPACE_SCOPED.has('find_practice'), LEAN.has('find_practice')]).toEqual(['extra', true, false])
    const listed = (tool(d, 'list_queries', {}).data.tools as Array<{ name: string; profile: string; capability: string; workspace_scoped: boolean }>).find((t) => t.name === 'find_practice')
    expect(listed).toMatchObject({ profile: 'extra', capability: 'read', workspace_scoped: true })
    const client = await mcpClient(d, '--tools', 'extra')
    try {
      const r = await client.callTool({ name: 'find_practice', arguments: { practice: 'retry', workspace: 'mesh', envelope: 'full' } })
      expect(r.isError).toBeFalsy()
      expect((r.structuredContent as { data: FindPracticeData }).data.totals.sites).toBe(6)
    } finally { await client.close() }
  })
})
