import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { ProofmeshError } from '../src/core/errors.js'
import type { CheckConformanceData } from '../src/core/generated.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { LEAN, PROFILE, WORKSPACE_SCOPED } from '../src/query/tools.js'
import { fixtureRepo, tmpDir, tool } from './helpers.js'
import { mcpClient } from './mcp-client.js'

const NAMES = ['gateway', 'ledger', 'jobs']
let d: string
const ids: Record<string, string> = {}
const roots: Record<string, string> = {}
const ask = (input: Record<string, unknown> = {}) => tool(d, 'check_conformance', { workspace: 'mesh', ...input })
const data = (input: Record<string, unknown> = {}) => ask(input).data as unknown as CheckConformanceData
const rule = (id: string, input: Record<string, unknown> = {}) => data({ rule: id, ...input }).rules[0]!
const repo = (id: string, name: string, input: Record<string, unknown> = {}) => rule(id, input).repositories.find((r) => r.name === name)!
const source = (ref: string) => ({ ref, date: '2026-03-01' })
const standards = [
  { id: 'ADR-014', title: 'every outbound call has a breaker', kind: 'practice', practice: 'circuit-breaker', scope: { repositories: ['gateway', 'ledger'] }, source: source('adr:014') },
  { id: 'ADR-015', kind: 'practice', practice: 'retry', scope: { repositories: ['jobs'] }, source: source('kg:retry') },
  { id: 'ADR-021', title: 'services never declare another service\'s tables', kind: 'data-ownership', tables: ['orders'], owner: 'ledger', source: source('kg:orders-owner') },
  { id: 'ADR-030', kind: 'boundary', boundary: 'no-resilience', scope: { repositories: ['gateway'] }, source: source('adr:030') },
  { id: 'ADR-031', kind: 'boundary', boundary: 'not-defined', scope: { repositories: ['gateway'] }, source: source('adr:031') },
]
const writeStandards = (list: unknown[] = standards) => fs.writeFileSync(path.join(roots.gateway!, '.proofmesh/standards.yaml'), JSON.stringify({ schema_version: '0.1', standards: list }))
const index = async (name: string) => { await indexRepository(d, ids[name]!) }

describe('FR2510 FR2511 FR2512 FR2513 FR2514 FR2515 FR2516 conformance of declared standards', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    for (const name of NAMES) {
      roots[name] = tmpDir(`pm-conformance-${name}-`)
      fs.cpSync(path.join(fixtureRepo('practices'), '..', name), roots[name], { recursive: true })
      const c = Catalog.open(d); ids[name] = c.addRepository(roots[name], name).id; c.addToWorkspace('mesh', [ids[name]], 'test'); c.close()
    }
    fs.writeFileSync(path.join(roots.gateway!, '.proofmesh/boundaries.yaml'), JSON.stringify({ schema_version: '0.1', areas: { clients: ['src/clients.ts'], resilience: ['src/resilience.ts'] }, rules: [{ name: 'no-resilience', from: 'clients', deny: ['resilience'] }] }))
    for (const name of ['gateway', 'ledger']) { fs.mkdirSync(path.join(roots[name]!, 'db')); fs.writeFileSync(path.join(roots[name]!, 'db/orders.sql'), 'CREATE TABLE orders (\n  id INT PRIMARY KEY\n);\n') }
    writeStandards()
    for (const name of NAMES) await index(name)
  }, 300000)

  it('FR2510 FR2511 checks a practice rule per repository, with the rule\'s source and date, file:line evidence and no new violation before a second snapshot', () => {
    const r = rule('ADR-014')
    expect(r).toMatchObject({ id: 'ADR-014', title: 'every outbound call has a breaker', kind: 'practice', defined_in: 'gateway', source: { ref: 'adr:014', date: '2026-03-01' }, totals: { compliant: 2, violating: 2, unknown: 0, new_violations: 0 } })
    expect(r.repositories.map((x) => [x.name, x.status, x.since, x.totals.violating])).toEqual([['gateway', 'checked', null, 1], ['ledger', 'checked', null, 1]])
    // The violating site comes first and reads back to its line; a name-only cover stays compliant but inferred.
    const gateway = r.repositories[0]!
    expect(gateway.sites.map((s) => [s.path, s.line, s.verdict, s.basis, s.new])).toEqual([['src/clients.ts', 8, 'violating', 'observed', null], ['src/clients.ts', 4, 'compliant', 'observed', null]])
    expect(gateway.sites[1]!.detail).toMatch(/covered by guard wrapper at src\/clients\.ts:4/)
    expect(tool(d, 'read_evidence', { repository_id: ids.gateway, evidence_ids: [gateway.sites[0]!.evidence_id] }).data.evidence).toMatchObject([{ path: 'src/clients.ts', start_line: 8 }])
    expect(r.repositories[1]!.sites[1]).toMatchObject({ verdict: 'compliant', basis: 'inferred' })
    expect(data().standards).toEqual([{ repository: 'gateway', path: '.proofmesh/standards.yaml', hash: expect.any(String) }])
  })

  it('FR2511 reports a site it cannot decide as unknown, never violating, and a repository with no snapshot as such', () => {
    const jobs = repo('ADR-015', 'jobs')
    expect(jobs.sites.map((s) => [s.verdict, s.basis])).toEqual([['unknown', 'inferred'], ['compliant', 'inferred']])
    expect(jobs.totals).toMatchObject({ violating: 0, unknown: 1, compliant: 1 })
    const c = Catalog.open(d); c.addRepository(tmpDir('pm-conformance-bare-'), 'bare'); c.close()
    fs.writeFileSync(path.join(roots.gateway!, '.proofmesh/standards.yaml'), JSON.stringify({ schema_version: '0.1', standards: [{ id: 'X', kind: 'practice', practice: 'retry', scope: { repositories: ['bare'] }, source: source('x') }] }))
    try {
      const answer = ask({ workspace: undefined })
      expect((answer.data as unknown as CheckConformanceData).rules[0]!.repositories[0]).toMatchObject({ name: 'bare', status: 'no_snapshot', snapshot_id: null, totals: { violating: 0 } })
      expect(answer.limitations.join(' ')).toMatch(/bare has no published snapshot/)
    } finally { writeStandards() }
  })

  it('FR2512 checks a boundary rule of the repository and a data-ownership rule across repositories', () => {
    const boundary = repo('ADR-030', 'gateway')
    expect(boundary.totals).toMatchObject({ compliant: null, violating: boundary.sites.length, unknown: 0 })
    expect(boundary.sites.length).toBeGreaterThan(0)
    expect(boundary.sites.every((s) => s.path === 'src/clients.ts' && s.verdict === 'violating' && s.basis === 'observed')).toBe(true)
    expect(boundary.sites.some((s) => s.subject.endsWith('-> guard'))).toBe(true)
    // A rule the repository's boundary rules do not define is unknown there, not compliant.
    expect(repo('ADR-031', 'gateway')).toMatchObject({ status: 'no_rule', sites: [], totals: { violating: 0, compliant: null } })
    // Only the owner may declare the table: the same declaration is compliant in ledger and violating in gateway.
    const owned = rule('ADR-021')
    expect(owned.repositories.map((r) => [r.name, r.totals.compliant, r.totals.violating])).toEqual([['gateway', 0, 1], ['jobs', 0, 0], ['ledger', 1, 0]])
    expect(owned.repositories[0]!.sites[0]).toMatchObject({ path: 'db/orders.sql', line: 1, subject: 'orders', verdict: 'violating', detail: 'declared here; ledger owns it' })
    expect(owned.repositories[2]!.sites[0]).toMatchObject({ verdict: 'compliant', detail: 'declared by its owner' })
    expect(tool(d, 'read_evidence', { repository_id: ids.gateway, evidence_ids: [owned.repositories[0]!.sites[0]!.evidence_id] }).data.evidence).toMatchObject([{ path: 'db/orders.sql' }])
    // The scope's paths narrow the sites.
    writeStandards([{ ...standards[0], scope: { repositories: ['gateway'], paths: ['src/other/*'] } }])
    try { expect(repo('ADR-014', 'gateway').sites).toEqual([]) } finally { writeStandards() }
  })

  it('FR2513 lists the violations that are new since the repository\'s previous snapshot', async () => {
    const file = path.join(roots.gateway!, 'src/clients.ts'), original = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, `${original}\nexport async function getRefund(id: string): Promise<Response> {\n  return fetch('http://localhost/refunds/' + id)\n}\n\nexport async function getCredit(id: string): Promise<Response> {\n  return guard(() => fetch('http://localhost/credits/' + id))\n}\n`)
    await index('gateway')
    const practice = repo('ADR-014', 'gateway')
    expect(practice.since).toMatchObject({ snapshot_id: expect.stringMatching(/^snap_/) })
    expect(practice.since!.snapshot_id).not.toBe(practice.snapshot_id)
    expect(practice.sites.filter((s) => s.verdict === 'violating').map((s) => [s.subject.split(':').pop(), s.new])).toEqual([['getInvoice', false], ['getRefund', true]])
    expect(practice.totals).toMatchObject({ violating: 2, new_violations: 1 })
    expect(repo('ADR-014', 'ledger').totals.new_violations).toBe(0)
    expect(repo('ADR-030', 'gateway').sites.filter((s) => s.new).map((s) => s.subject)).toEqual([expect.stringContaining('getCredit')])
    expect(rule('ADR-021').repositories[0]!.totals.new_violations).toBe(0)
    expect(data().totals).toMatchObject({ rules: 5, new_violations: 2 })
  })

  it('FR2514 refuses a standards file that breaks its schema, names what it can answer for, and holds the limits', () => {
    const file = path.join(roots.gateway!, '.proofmesh/standards.yaml')
    try {
      writeStandards([{ id: 'A', kind: 'practice', source: source('x') }])
      expect(() => ask()).toThrow(/gateway: \.proofmesh\/standards\.yaml: \/standards\/0 must have required property 'practice'/)
      writeStandards([{ ...standards[0], source: { ref: 'x', date: 'March' } }])
      expect(() => ask()).toThrow(/standards\/0\/source\/date/)
      writeStandards([standards[0], standards[0]])
      expect(() => ask()).toThrow(/rule ADR-014 is defined twice/)
      writeStandards([{ id: 'A', kind: 'practice', practice: 'quorum', source: source('x') }])
      expect(() => ask()).toThrow(/rule A: no practice named quorum; defined: bulkhead, circuit-breaker, idempotency, retry, timeout/)
      writeStandards([{ id: 'A', kind: 'data-ownership', tables: ['t'], owner: 'nobody', source: source('x') }])
      expect(() => ask()).toThrow(/owner nobody is not a registered repository/)
      fs.writeFileSync(file, 'standards: [')
      expect(() => ask()).toThrow(/standards\.yaml/)
    } finally { writeStandards() }
    let err: ProofmeshError | undefined
    try { ask({ rule: 'ADR-999' }) } catch (e) { err = e as ProofmeshError }
    expect(err).toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('ADR-014, ADR-015, ADR-021, ADR-030, ADR-031') })
    expect(() => ask({ repository_id: ids.jobs })).toThrow(/not both/)
    const cut = ask({ rule: 'ADR-014', limits: { max_rows: 1 } })
    expect(cut.completion).toMatchObject({ truncated: true, stop_reasons: ['max_rows'] })
    expect((cut.data as unknown as CheckConformanceData).rules[0]!.repositories.map((r) => [r.sites.length, r.sites_omitted > 0])).toEqual([[1, true], [1, true]])
    expect((cut.data as unknown as CheckConformanceData).rules[0]!.totals.violating).toBe(3)
    const budget = JSON.stringify(ask()).length - 600
    const tight = ask({ limits: { max_bytes: budget } })
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(budget)
    expect(tight.completion.stop_reasons).toContain('max_bytes')
  })

  it('FR2515 a standards file without rules for the answer says so, and nothing in it is executed', () => {
    const answer = ask({ workspace: undefined, repository_id: ids.jobs })
    expect((answer.data as unknown as CheckConformanceData).rules).toEqual([])
    expect(answer.limitations.join(' ')).toMatch(/has \.proofmesh\/standards\.yaml/)
  })

  it('FR2510 FR2515 is a read-only workspace tool in the extra profile, listed by list_queries and over MCP', async () => {
    expect([PROFILE.check_conformance, WORKSPACE_SCOPED.has('check_conformance'), LEAN.has('check_conformance')]).toEqual(['extra', true, false])
    const listed = (tool(d, 'list_queries', {}).data.tools as Array<{ name: string; profile: string; capability: string; workspace_scoped: boolean }>).find((t) => t.name === 'check_conformance')
    expect(listed).toMatchObject({ profile: 'extra', capability: 'read', workspace_scoped: true })
    const client = await mcpClient(d, '--tools', 'extra')
    try {
      const r = await client.callTool({ name: 'check_conformance', arguments: { workspace: 'mesh', rule: 'ADR-014', envelope: 'full' } })
      expect(r.isError).toBeFalsy()
      expect((r.structuredContent as { data: CheckConformanceData }).data.rules[0]!.totals.violating).toBe(3)
    } finally { await client.close() }
  })
})
