import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CheckConformanceData } from '../src/core/generated.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { cli, fixtureRepo, tmpDir, tool } from './helpers.js'

let d: string
const ids: Record<string, string> = {}
const gaps = (input: Record<string, unknown> = {}, gap: Record<string, unknown> = {}) => {
  const e = tool(d, 'check_conformance', { ...(input.repository_id ? {} : { workspace: 'mesh' }), rule: 'ADR-014', gaps: gap, ...input })
  return { ...(e.data as unknown as CheckConformanceData).gaps!, e }
}
const where = (g: ReturnType<typeof gaps>) => g.rows.map((r) => `${r.service}:${r.site.in}`)

describe('FR3900 FR3901 FR3902 FR3903 FR3904 FR3905 three-way gap report', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    for (const name of ['gateway', 'jobs']) {
      const root = tmpDir(`pm-gaps-${name}-`)
      fs.cpSync(path.join(fixtureRepo('practices'), '..', name), root, { recursive: true })
      const c = Catalog.open(d); ids[name] = c.addRepository(root, name).id; c.addToWorkspace('mesh', [ids[name]!], 'test'); c.close()
      if (name === 'gateway') {
        const rule = { kind: 'practice', practice: 'circuit-breaker', source: { ref: 'adr:014', date: '2026-03-01' } }
        fs.writeFileSync(path.join(root, '.proofmesh/standards.yaml'), JSON.stringify({ schema_version: '0.1', standards: [
          { id: 'ADR-014', ...rule }, { id: 'ADR-015', ...rule, scope: { paths: ['src/elsewhere/*'] } }] }))
      }
      await indexRepository(d, ids[name]!)
    }
  }, 300000)

  it('FR3900 adds nothing without the gaps input', () => {
    expect((tool(d, 'check_conformance', { workspace: 'mesh', rule: 'ADR-014' }).data as unknown as CheckConformanceData).gaps).toBeUndefined()
  })

  it('FR3900 FR3902 gives one row per site with a verdict and its own evidence for each axis, unknown where nothing is imported, and says the report is not complete', () => {
    const g = gaps({ repository_id: ids.gateway })
    expect(g.rows.map((r) => [r.site.in, r.declared.verdict, r.static.verdict, r.observed.verdict])).toEqual([
      ['src/clients:getInvoice', 'yes', 'no', 'unknown'], ['src/clients:getOrder', 'yes', 'yes', 'unknown']])
    const [invoice] = g.rows
    expect(invoice).toMatchObject({ rule: 'ADR-014', service: 'gateway',
      declared: { evidence: { kind: 'standard', ref: expect.stringContaining('.proofmesh/standards.yaml#ADR-014 (adr:014)') } },
      static: { evidence: { kind: 'observed', ref: 'src/clients.ts:8', evidence_id: expect.any(String) } },
      observed: { calls: null, hot: null, evidence: { kind: 'none' } } })
    expect(g.totals).toMatchObject({ sites: 2, static: { yes: 1, no: 1, unknown: 0 }, observed: { yes: 0, no: 0, unknown: 2 }, complete: false })
    expect(g.e.limitations.join(' ')).toMatch(/No runtime call observations are imported/)
  })

  it('FR3901 filters by disagreement: required, uncovered and hot; covered but never seen to run', () => {
    const file = path.join(tmpDir(), 'calls.json')
    fs.writeFileSync(file, JSON.stringify({ schema_version: '0.4', source: 'otel', window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }, calls: [{ from: 'src/resilience.ts#guard', to: 'src/clients.ts#getInvoice', count: 500 }] }))
    expect(cli(['--data-dir', d, 'observe', 'import', ids.gateway!, file]).status).toBe(0)
    const all = gaps({ repository_id: ids.gateway })
    expect(all.rows.find((r) => r.site.in === 'src/clients:getInvoice')!.observed).toMatchObject({ verdict: 'yes', calls: 500, hot: true, evidence: { kind: 'runtime', ref: 'otel 2026-01-01T00:00:00Z/2026-01-02T00:00:00Z' } })
    expect(where(gaps({ repository_id: ids.gateway }, { declared: 'yes', static: 'no', hot: true }))).toEqual(['gateway:src/clients:getInvoice'])
    expect(where(gaps({ repository_id: ids.gateway }, { static: 'yes', observed: 'no' }))).toEqual(['gateway:src/clients:getOrder'])
    expect(where(gaps({ repository_id: ids.gateway }, { static: 'no', hot: false }))).toEqual([])
    // Totals count every site, not the matching ones, and with enough evidence and no unknowns the absence is complete.
    const one = gaps({ repository_id: ids.gateway }, { static: 'yes', observed: 'no' })
    expect(one.totals).toMatchObject({ sites: 2, matched: 1, observed: { yes: 1, no: 1, unknown: 0 }, complete: true })
    expect(one.filter).toEqual({ declared: null, static: 'yes', observed: 'no', hot: null })
  })

  it('FR3902 counts the unknown sites of an absence: a repository with no observation or only name matches keeps the report incomplete', () => {
    const g = gaps()
    expect(g.groups.map((x) => [x.name, x.sites, x.static.unknown, x.observed.unknown, x.complete])).toEqual([['gateway', 2, 0, 0, true], ['jobs', 2, 2, 2, false]])
    expect(g.totals).toMatchObject({ sites: 4, static: { yes: 1, no: 1, unknown: 2 }, observed: { yes: 1, no: 1, unknown: 2 }, complete: false })
    // jobs is unknown on both axes, so it never appears as an absence.
    expect(where(gaps({}, { static: 'no' }))).toEqual(['gateway:src/clients:getInvoice'])
    expect(gaps({}, { static: 'unknown' }).rows.every((r) => r.service === 'jobs' && r.observed.verdict === 'unknown')).toBe(true)
  })

  it('FR3903 gives unknown, never no, below runtime_min_calls', () => {
    const g = gaps({ repository_id: ids.gateway, runtime_min_calls: 100000 })
    expect(g.rows.map((r) => r.observed)).toEqual([expect.objectContaining({ verdict: 'unknown', hot: null }), expect.objectContaining({ verdict: 'unknown', hot: null })])
    expect(gaps({ repository_id: ids.gateway, runtime_min_calls: 100000 }, { observed: 'no' }).rows).toEqual([])
    expect(g.totals.complete).toBe(false)
  })

  it('FR3904 says declared is no where the rule\'s scope leaves a site out, and holds rows to max_rows', () => {
    const g = gaps({ repository_id: ids.gateway, rule: 'ADR-015' })
    expect(g.rows.map((r) => r.declared)).toEqual([expect.objectContaining({ verdict: 'no', detail: 'ADR-015 does not scope src/clients.ts' }), expect.objectContaining({ verdict: 'no' })])
    expect(g.totals.declared).toEqual({ yes: 0, no: 2, unknown: 0 })
    const cut = gaps({ repository_id: ids.gateway, limits: { max_rows: 1 } })
    expect(cut).toMatchObject({ rows_omitted: 1, totals: { matched: 2 } })
    expect(cut.rows).toHaveLength(1)
    expect(cut.e.completion).toMatchObject({ truncated: true, stop_reasons: ['max_rows'] })
  })
})
