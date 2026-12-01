import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CheckConformanceData, FindPracticeData } from '../src/core/generated.js'
import { check } from '../src/core/schemas.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { cli, fixtureRepo, tmpDir, tool } from './helpers.js'

let d: string
const ids: Record<string, string> = {}, roots: Record<string, string> = {}
const practice = (input: Record<string, unknown> = {}) => tool(d, 'find_practice', { practice: 'circuit-breaker', workspace: 'mesh', ...input })
const runtime = (name: string, input: Record<string, unknown> = {}) => (practice(input).data as unknown as FindPracticeData).repositories.find((r) => r.name === name)!.runtime
const write = (name: string, text: string) => { const f = path.join(tmpDir(), name); fs.writeFileSync(f, text); return f }
const metrics = (text: string, format: string, ...flags: string[]) => cli(['--data-dir', d, 'observe', 'import-metrics', ids.gateway!, write('metrics.txt', text), '--format', format, ...flags])
const WINDOW = ['--from', '2026-01-01T00:00:00Z', '--to', '2026-01-02T00:00:00Z']
const r4j = (app: string, o: { notPermitted?: number; open?: boolean; retried?: number } = {}) => `
# TYPE resilience4j_circuitbreaker_calls_seconds summary
resilience4j_circuitbreaker_calls_seconds_count{application="${app}",kind="successful",name="backendA"} 380
resilience4j_circuitbreaker_calls_seconds_count{application="${app}",kind="failed",name="backendA"} 20
resilience4j_circuitbreaker_calls_seconds_sum{application="${app}",kind="successful",name="backendA"} 12.5
resilience4j_circuitbreaker_not_permitted_calls_total{application="${app}",kind="not_permitted",name="backendA"} ${o.notPermitted ?? 0}
resilience4j_circuitbreaker_state{application="${app}",name="backendA",state="closed"} ${o.open ? 0 : 1}
resilience4j_circuitbreaker_state{application="${app}",name="backendA",state="open"} ${o.open ? 1 : 0}
resilience4j_retry_calls_total{application="${app}",kind="successful_without_retry",name="backendA"} ${390 - (o.retried ?? 0)}
resilience4j_retry_calls_total{application="${app}",kind="successful_with_retry",name="backendA"} ${o.retried ?? 0}
resilience4j_retry_calls_total{application="${app}",kind="failed_without_retry",name="backendA"} 10
`
const polly = (service: string, namespace: string) => JSON.stringify({ resourceMetrics: [{
  resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }, { key: 'service.namespace', value: { stringValue: namespace } }] },
  scopeMetrics: [{ metrics: [
    { name: 'resilience.polly.strategy.events', sum: { dataPoints: [
      { attributes: [{ key: 'event.name', value: { stringValue: 'OnCircuitOpened' } }, { key: 'resilience-pipeline.name', value: { stringValue: 'orders' } }, { key: 'resilience-strategy.name', value: { stringValue: 'breaker' } }], asInt: '2', startTimeUnixNano: '1767225600000000000', timeUnixNano: '1767312000000000000' },
      { attributes: [{ key: 'event.name', value: { stringValue: 'OnRetry' } }, { key: 'resilience-pipeline.name', value: { stringValue: 'orders' } }, { key: 'resilience-strategy.name', value: { stringValue: 'retry' } }], asInt: '5', startTimeUnixNano: '1767225600000000000', timeUnixNano: '1767312000000000000' }] } },
    { name: 'resilience.polly.pipeline.duration', histogram: { dataPoints: [
      { attributes: [{ key: 'resilience-pipeline.name', value: { stringValue: 'orders' } }], count: '900', startTimeUnixNano: '1767225600000000000', timeUnixNano: '1767312000000000000' }] } }] }] }] })

describe('FR4600 FR4601 FR4602 FR4603 FR4604 FR4605 FR4606 FR4607 FR4608 resilience metrics and the sampling rate', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    for (const name of ['gateway', 'jobs']) {
      const root = tmpDir(`pm-resilience-${name}-`)
      fs.cpSync(path.join(fixtureRepo('practices'), '..', name), root, { recursive: true })
      roots[name] = root
      const c = Catalog.open(d); ids[name] = c.addRepository(root, name).id; c.addToWorkspace('mesh', [ids[name]!], 'test'); c.close()
      if (name === 'gateway') {
        fs.writeFileSync(path.join(root, '.proofmesh/standards.yaml'), JSON.stringify({ schema_version: '0.1', standards: [{ id: 'ADR-014', kind: 'practice', practice: 'circuit-breaker', source: { ref: 'adr:014', date: '2026-03-01' } }] }))
        fs.writeFileSync(path.join(root, '.proofmesh/services.yaml'), JSON.stringify({ schema_version: '0.1', services: [
          { id: 'service:shop/gateway', repository: 'gateway', aliases: ['edge-gateway'] },
          { id: 'service:shop/orders', repository: 'jobs', telemetry: [{ namespace: 'shop', name: 'orders' }] }] }))
      }
      await indexRepository(d, ids[name]!)
    }
  }, 300000)

  it('FR4600 FR4601 FR4603 FR4604 says never tripped and never retried only with the window, call count and no sampling, mapping the service label by the identity map', () => {
    const r = metrics(r4j('edge-gateway'), 'prometheus', ...WINDOW)
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/emits no metric, so Polly metrics can show that a protection fired/)
    expect(r.stdout).toMatch(/2 resilience components imported for gateway .*2 mapped to a service, 0 service labels not in the identity map/)
    const s = runtime('gateway')!
    expect(s).toMatchObject({ observed: false, calls: 0, sample_rate: null })
    expect(s.resilience).toMatchObject({ sources: ['metrics.txt'], window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' } })
    expect(s.resilience!.breaker_never_trips).toMatchObject({ verdict: 'yes', calls: 400, fired: 0, sample_rate: null, window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' },
      components: [{ component: 'backendA', service: 'service:shop/gateway', label: 'edge-gateway', calls: 400, fired: 0, opened: false }] })
    expect(s.resilience!.retry_never_retries).toMatchObject({ verdict: 'yes', calls: 400, fired: 0 })
    expect(s.resilience!.note).toMatch(/Metric counters count every call .* at least 100 calls/)
  })

  it('FR4604 gives unknown below runtime_min_calls, never yes', () => {
    const r = runtime('gateway', { runtime_min_calls: 5000 })!.resilience!
    expect([r.breaker_never_trips.verdict, r.retry_never_retries.verdict]).toEqual(['unknown', 'unknown'])
    expect(r.breaker_never_trips).toMatchObject({ calls: 400, window: { from: '2026-01-01T00:00:00Z' } })
  })

  it('FR4604 says no, whatever the call count, once a breaker rejected a call or was open and a call needed a retry', () => {
    expect(metrics(r4j('edge-gateway', { notPermitted: 7, open: true, retried: 30 }), 'prometheus', '--source', 'later', ...WINDOW).status).toBe(0)
    const r = runtime('gateway', { runtime_min_calls: 5000 })!.resilience!
    expect(r.breaker_never_trips).toMatchObject({ verdict: 'no', fired: 7, components_total: 2 })
    expect(r.breaker_never_trips.components.map((c) => c.opened)).toEqual([true, false])
    expect(r.retry_never_retries).toMatchObject({ verdict: 'no', fired: 30 })
  })

  it('FR4602 keeps a service label the map does not declare with the repository, claimed for no service, and stores a mapped one under its own repository', () => {
    const r = metrics(r4j('mystery'), 'prometheus', '--source', 'stray', ...WINDOW)
    expect(r.stdout).toMatch(/1 service label not in the identity map/)
    expect(r.stdout).toMatch(/unmapped: mystery: kept with gateway and claimed for no service/)
    const o = cli(['--data-dir', d, 'observe', 'import-metrics', ids.gateway!, write('otlp.json', polly('orders', 'shop')), '--format', 'otlp-metrics'])
    expect(o.status).toBe(0)
    expect(o.stdout).toMatch(/shop\/orders: stored for jobs/)
    const j = runtime('jobs')!.resilience!
    // Polly emits nothing for a strategy that never fired, so a Polly component is one that did: here the window comes from the datapoints.
    expect(j.window.from).toBe('2026-01-01T00:00:00.000Z')
    expect(j.breaker_never_trips).toMatchObject({ verdict: 'no', calls: 900, fired: 2, components: [{ component: 'orders/breaker', service: 'service:shop/orders', label: 'shop/orders', opened: true }] })
    expect(j.retry_never_retries).toMatchObject({ verdict: 'no', fired: 5 })
    const g = runtime('gateway')!.resilience!
    expect(g.breaker_never_trips.components_total).toBe(3)
    expect(g.breaker_never_trips.components.find((c) => c.label === 'mystery')).toMatchObject({ service: null })
  })

  it('FR4602 maps a service label by the identity map of the sealed snapshot, not by the file as it stands now', () => {
    const file = path.join(roots.gateway!, '.proofmesh/services.yaml'), before = fs.readFileSync(file, 'utf8')
    // Declared in the working tree after indexing: the snapshot's map is what answers.
    fs.writeFileSync(file, JSON.stringify({ schema_version: '0.1', services: [{ id: 'service:shop/gateway', repository: 'gateway', aliases: ['edge-gateway', 'late-alias'] }] }))
    try {
      const r = metrics(r4j('late-alias'), 'prometheus', '--source', 'late', ...WINDOW)
      expect(r.stdout).toMatch(/1 service label not in the identity map/)
      expect(r.stdout).toMatch(/unmapped: late-alias/)
    } finally { fs.writeFileSync(file, before) }
  })

  it('FR4600 refuses a file with no breaker or retry metric, a bad format and a bad rate', () => {
    expect(metrics('up 1\n', 'prometheus').stderr).toMatch(/holds no Resilience4j or Polly/)
    expect(metrics('x', 'statsd').stderr).toMatch(/--format takes otlp-metrics, prometheus/)
    expect(metrics('not a sample', 'prometheus').stderr).toMatch(/not a sample line/)
    expect(cli(['--data-dir', d, 'observe', 'import', ids.gateway!, write('c.json', '{}'), '--sample-rate', '2']).stderr).toMatch(/--sample-rate takes a fraction/)
  })

  it('FR4605 FR4606 states the sampling rate with the window and call count of every runtime verdict, and null when an import recorded none', () => {
    const file = (source: string) => write('calls.json', JSON.stringify({ schema_version: '0.4', source, window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }, calls: [{ from: 'src/resilience.ts#guard', to: 'src/clients.ts#getInvoice', count: 500 }] }))
    expect(cli(['--data-dir', d, 'observe', 'import', ids.gateway!, file('sampled'), '--sample-rate', '0.1']).stdout).toMatch(/sample rate 0.1/)
    const s = runtime('gateway')!
    expect(s).toMatchObject({ sample_rate: 0.1, calls: 500, enough: true })
    expect(s.note).toMatch(/sampled at 0.1 \(about 5000 calls made\)/)
    for (const c of [s.configured_never_fires, s.unprotected_hot]) expect(c).toMatchObject({ sample_rate: 0.1, calls: 500, window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' } })
    // Another import without a rate leaves the rate unknown rather than assuming one.
    expect(cli(['--data-dir', d, 'observe', 'import', ids.gateway!, file('unsampled')]).status).toBe(0)
    const u = runtime('gateway')!
    expect(u).toMatchObject({ sample_rate: null, calls: 1000 })
    expect(u.note).toMatch(/sampling rate not recorded/)
    // Under the evidence threshold the verdict is unknown, and the section still carries the window, rate and count.
    const few = runtime('gateway', { runtime_min_calls: 100000 })!
    expect(few.configured_never_fires).toMatchObject({ yes: 0, no: 0, unknown: 1, calls: 1000, sample_rate: null })
  })

  it('FR4606 FR4607 carries the rate and window into the observed verdict of a gap row and validates against the schemas', () => {
    const e = tool(d, 'check_conformance', { workspace: 'mesh', rule: 'ADR-014', gaps: {} })
    const row = (e.data as unknown as CheckConformanceData).gaps!.rows.find((r) => r.site.in === 'src/clients:getInvoice' && r.service === 'gateway')!
    expect(row.observed.detail).toMatch(/1000 observed calls.*2026-01-01T00:00:00Z to 2026-01-02T00:00:00Z, sample rate not recorded/)
    for (const [name, input] of [['find_practice', { practice: 'circuit-breaker', workspace: 'mesh' }], ['check_conformance', { workspace: 'mesh', rule: 'ADR-014' }]] as const)
      expect(check(`tools/${name}.data.schema.json`, tool(d, name, input).data)).toBeUndefined()
    expect((tool(d, 'check_conformance', { workspace: 'mesh', rule: 'ADR-014' }).data as unknown as CheckConformanceData).rules[0]!.repositories.find((x) => x.name === 'gateway')!.runtime!.resilience!.breaker_never_trips.verdict).toBe('no')
  })

  it('FR4600 lists a metrics import beside the other observations', () => {
    expect(cli(['--data-dir', d, 'observe', 'list', ids.gateway!]).stdout).toMatch(/metrics\.txt  2026-01-01T00:00:00Z to 2026-01-02T00:00:00Z/)
  })
})
