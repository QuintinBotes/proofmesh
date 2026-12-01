import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CheckConformanceData, FindPracticeData } from '../src/core/generated.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { cli, fixtureRepo, tmpDir, tool } from './helpers.js'

let d: string
const ids: Record<string, string> = {}
const practice = (input: Record<string, unknown> = {}) => tool(d, 'find_practice', { practice: 'circuit-breaker', workspace: 'mesh', ...input })
const runtime = (name: string, input: Record<string, unknown> = {}) => (practice(input).data as unknown as FindPracticeData).repositories.find((r) => r.name === name)!.runtime
const observe = (calls: unknown[], source = 'otel') => {
  const file = path.join(tmpDir(), 'calls.json')
  fs.writeFileSync(file, JSON.stringify({ schema_version: '0.4', source, window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }, calls }))
  expect(cli(['--data-dir', d, 'observe', 'import', ids.gateway!, file]).status).toBe(0)
}

describe('FR3220 FR3221 FR3222 FR3223 FR3224 runtime observations joined to practice sites', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    for (const name of ['gateway', 'jobs']) {
      const root = tmpDir(`pm-runtime-practice-${name}-`)
      fs.cpSync(path.join(fixtureRepo('practices'), '..', name), root, { recursive: true })
      const c = Catalog.open(d); ids[name] = c.addRepository(root, name).id; c.addToWorkspace('mesh', [ids[name]!], 'test'); c.close()
      if (name === 'gateway') fs.writeFileSync(path.join(root, '.proofmesh/standards.yaml'), JSON.stringify({ schema_version: '0.1', standards: [{ id: 'ADR-014', kind: 'practice', practice: 'circuit-breaker', source: { ref: 'adr:014', date: '2026-03-01' } }] }))
      await indexRepository(d, ids[name]!)
    }
  }, 300000)

  it('FR3220 says plainly that no runtime data covers the sites when nothing is imported, and adds no runtime section', () => {
    expect(runtime('gateway')).toBeUndefined()
    expect(practice().limitations.join(' ')).toMatch(/No runtime call observations are imported/)
  })

  it('FR3221 FR3222 names a covered site nothing exercised and an unprotected hot site, each with the window, sources and call count', () => {
    observe([{ from: 'src/resilience.ts#guard', to: 'src/clients.ts#getInvoice', count: 500 }])
    const r = runtime('gateway')!
    expect(r).toMatchObject({ observed: true, enough: true, calls: 500, sample_rate: null, sources: ['otel'], window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' } })
    expect(r.note).toMatch(/500 observed calls in .* sampling rate not recorded/)
    // getOrder is covered by guard() and was never seen to run; getInvoice is uncovered and takes every call.
    expect(r.configured_never_fires).toMatchObject({ yes: 1, no: 0, unknown: 0, sites: [{ path: 'src/clients.ts', line: 4, in: 'src/clients:getOrder', calls: 0 }] })
    expect(r.unprotected_hot).toMatchObject({ yes: 1, no: 0, unknown: 0, sites: [{ path: 'src/clients.ts', line: 8, in: 'src/clients:getInvoice', calls: 500 }] })
    // A site is hot only among the most-called: with one slot and a busier covered site, the uncovered one is not.
    observe([{ from: 'src/resilience.ts#guard', to: 'src/clients.ts#getOrder', count: 900 }], 'second')
    expect(runtime('gateway', { runtime_hot: 1 })!.unprotected_hot).toMatchObject({ yes: 0, no: 1 })
    expect(runtime('gateway')!.configured_never_fires).toMatchObject({ yes: 0, no: 1 })
  })

  it('FR3222 gives unknown, never no, with too little evidence or none for the repository', () => {
    const few = runtime('gateway', { runtime_min_calls: 100000 })!
    expect(few).toMatchObject({ enough: false, min_calls: 100000 })
    expect(few.note).toMatch(/under the 100000 needed, so every verdict is unknown/)
    for (const c of [few.configured_never_fires, few.unprotected_hot]) expect(c).toMatchObject({ yes: 0, no: 0, sites: [] })
    expect([few.configured_never_fires.unknown, few.unprotected_hot.unknown]).toEqual([1, 1])
    // jobs has no observation, and its sites are by name only: unknown whatever the evidence.
    const jobs = runtime('jobs')!
    expect(jobs).toMatchObject({ observed: false, window: null, calls: 0, enough: false })
    expect(jobs.note).toMatch(/No imported observation covers jobs/)
    expect(jobs.unprotected_hot).toMatchObject({ yes: 0, no: 0, unknown: 2 })
  })

  it('FR3223 reports the same runtime section for a practice rule of check_conformance', () => {
    const r = (tool(d, 'check_conformance', { workspace: 'mesh', rule: 'ADR-014' }).data as unknown as CheckConformanceData).rules[0]!.repositories.find((x) => x.name === 'gateway')!
    expect(r.runtime).toMatchObject({ observed: true, enough: true, calls: 1400, configured_never_fires: { yes: 0, no: 1 }, unprotected_hot: { yes: 1, no: 0, sites: [{ in: 'src/clients:getInvoice', calls: 500 }] } })
  })
})
