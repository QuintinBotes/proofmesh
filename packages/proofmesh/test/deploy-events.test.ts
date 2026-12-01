import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CheckConformanceData, FindPracticeData } from '../src/core/generated.js'
import { check } from '../src/core/schemas.js'
import { environmentsOf } from '../src/cli/entity-export.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { liveDuring, readDeploys } from '../src/observations/deploys.js'
import { cli, fixtureRepo, ROOT, tmpDir, tool } from './helpers.js'

const sample = (...p: string[]) => path.join(ROOT, 'fixtures', ...p)
const git = (repo: string, ...args: string[]) => { const r = spawnSync('git', ['-C', repo, '-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], { encoding: 'utf8' }); expect(r.status, r.stderr).toBe(0); return r.stdout.trim() }
const lines = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
const MAP = `schema_version: "0.1"
services:
  - id: service:shop/orders
    repository: orders
  - id: service:shop/gateway
    repository: gateway
`
const ONE = '1'.repeat(40), TWO = '2'.repeat(40)

let d: string
const ids: Record<string, string> = {}, roots: Record<string, string> = {}, commits: Record<string, string[]> = {}
const run = (...args: string[]) => cli(['--data-dir', d, ...args])
const ok = (...args: string[]) => { const r = run(...args); expect(r.status, r.stderr).toBe(0); return r.stdout }
const write = (name: string, text: string) => { const f = path.join(tmpDir(), name); fs.writeFileSync(f, text); return f }
/** A fixture's events with its stand-in commits replaced by the two commits the test made in `orders`. */
const events = (name: string) => write(name, fs.readFileSync(sample('deploy-events', name), 'utf8').replaceAll(ONE, commits.orders![0]!).replaceAll(TWO, commits.orders![1]!))
const stored = (name: string) => { const c = Catalog.open(d); try { return c.deployments(ids[name]!) } finally { c.close() } }
const imports = (...flags: string[]) => ok('observe', 'import-queries', ids.orders!, sample('query-observations', 'slow.log'), '--format', 'slow-log', ...flags)
const queryImports = () => {
  const env = tool(d, 'get_query_observations', { repository_id: ids.orders })
  expect(check('tools/get_query_observations.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
  return { imports: Object.fromEntries((env.data.imports as Array<{ source: string; deployed: any }>).map((i) => [i.source, i.deployed])), limitations: env.limitations.join('\n') }
}
const exported = (name: string, ...flags: string[]) => { const out = path.join(tmpDir(), name); ok('export', ids.orders!, '--out', out, '--format', 'entities', ...flags); return lines(out) }
const tables = (rows: Array<Record<string, any>>) => rows.find((r) => r.kind === 'summary' && r.name === 'tables')!

describe('FR4300 FR4301 FR4302 FR4303 FR4304 FR4305 FR4306 FR4307 FR4308 FR4309 imported deployment events (fixtures/deploy-events)', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    for (const [name, fixture] of [['orders', fixtureRepo('ts-orm-load')], ['gateway', path.join(fixtureRepo('practices'), '..', 'gateway')]] as const) {
      const root = roots[name] = tmpDir(`pm-deploy-${name}-`)
      fs.cpSync(fixture, root, { recursive: true })
      fs.mkdirSync(path.join(root, '.proofmesh'), { recursive: true })
      if (name === 'orders') fs.writeFileSync(path.join(root, '.proofmesh/services.yaml'), MAP)
      else fs.writeFileSync(path.join(root, '.proofmesh/standards.yaml'), JSON.stringify({ schema_version: '0.1', standards: [{ id: 'ADR-014', kind: 'practice', practice: 'circuit-breaker', source: { ref: 'adr:014', date: '2026-03-01' } }] }))
      git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'one')
      fs.writeFileSync(path.join(root, 'NOTES.md'), 'two\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'two')
      commits[name] = git(root, 'log', '--format=%H', '--reverse').split('\n')
      const c = Catalog.open(d); ids[name] = c.addRepository(root, name).id; c.addToWorkspace('mesh', [ids[name]!], 'test'); c.close()
      await indexRepository(d, ids[name]!)
    }
  }, 300000)

  it('FR4307 FR4303 says the live commit is unknown, and gives a fact no environments, when nothing is imported', () => {
    imports('--source', 'early', '--from', '2025-12-01T00:00:00Z', '--to', '2025-12-02T00:00:00Z')
    const q = queryImports()
    expect(q.imports.early).toMatchObject({ imported: false, known: false, environments: [], snapshot_commit: commits.orders![1] })
    expect(q.imports.early.note).toMatch(/No deployment events are imported \(observe import-deploys\)/)
    expect(q.limitations).toMatch(/no known live commit/)
    expect(tables(exported('none.jsonl', '--include-names')).fact.environments).toBeNull()
  })

  it('FR4300 reads JSON and CSV alike, and refuses a file that is not (service, env, commit, deployed_at) with nothing stored', () => {
    const json = readDeploys(sample('deploy-events', 'deploys.json')), csv = readDeploys(sample('deploy-events', 'deploys.csv'))
    expect(csv.deployments).toEqual(json.deployments)
    expect(json).toMatchObject({ source: 'ci-deploys', deployments: expect.arrayContaining([{ service: 'orders', env: 'prod', commit: ONE, deployed_at: '2026-01-01T09:00:00Z' }]) })
    expect(readDeploys(write('a.json', JSON.stringify([{ service: 'orders', env: 'prod', commit: 'abcdef1', deployed_at: '2026-01-01T09:00:00+02:00' }]))).deployments).toHaveLength(1)
    for (const [name, text, why] of [
      ['date.json', '[{"service":"orders","env":"prod","commit":"abcdef1","deployed_at":"2026-01-01"}]', /deployed_at/],
      ['sha.json', '[{"service":"orders","env":"prod","commit":"main","deployed_at":"2026-01-01T09:00:00Z"}]', /commit/],
      ['cols.csv', 'service,env,commit\norders,prod,abcdef1\n', /deployed_at/],
      ['empty.json', '[]', /deployments/],
    ] as const) {
      const r = run('observe', 'import-deploys', 'mesh', write(name, text))
      expect(r.status, name).not.toBe(0)
      expect(r.stderr, name).toMatch(why)
    }
    expect(stored('orders')).toEqual([])
  })

  it('FR4301 maps a deploy service name through the service identity map to the repository that declares it, and lists a name it cannot map', () => {
    const out = ok('observe', 'import-deploys', 'mesh', events('deploys.json'))
    expect(out).toMatch(/4 deployment events imported from ci-deploys for 1 repository; 1 event skipped, service not mapped/)
    expect(out).toMatch(/ledger: not in the service map/)
    expect(stored('orders').map((e) => [e.service, e.env, e.commit === commits.orders![0] ? 'one' : 'two', e.deployed_at])).toEqual([
      ['service:shop/orders', 'prod', 'one', '2026-01-01T09:00:00Z'], ['service:shop/orders', 'prod', 'two', '2026-01-10T09:00:00Z'], ['service:shop/orders', 'prod', 'one', '2026-01-12T09:00:00Z'], ['service:shop/orders', 'staging', 'two', '2026-01-05T09:00:00Z']])
    expect(stored('gateway')).toEqual([])
    // The same source again, as CSV, replaces the events and does not add to them.
    expect(ok('observe', 'import-deploys', 'mesh', events('deploys.csv'), '--source', 'ci-deploys')).toMatch(/4 deployment events imported from ci-deploys .*, replacing 4/)
    expect(stored('orders')).toHaveLength(4)
    // One repository with no map in scope: a service named like the repository is its own.
    expect(ok('observe', 'import-deploys', 'gateway', write('gw.json', JSON.stringify([{ service: 'gateway', env: 'prod', commit: commits.gateway![0], deployed_at: '2025-12-20T00:00:00Z' }])), '--source', 'lone')).toMatch(/1 deployment event imported/)
    expect(stored('gateway')).toMatchObject([{ service: 'gateway', env: 'prod', source: 'lone' }])
    const c = Catalog.open(d)
    try { c.importDeployments('lone', new Map([[ids.gateway!, []]]), 'test') } finally { c.close() }
    expect(stored('gateway')).toEqual([])
  })

  it('FR4302 an export carries valid_from and valid_to per environment from the deploy times, beside the commit time', () => {
    const rows = exported('env.jsonl', '--include-names'), fact = tables(rows)
    expect(rows[0]).toMatchObject({ record: 'header', commit: commits.orders![1] })
    expect(fact.fact.environments).toEqual([
      { service: 'service:shop/orders', env: 'prod', valid_from: '2026-01-10T09:00:00Z', valid_to: '2026-01-12T09:00:00Z' },
      { service: 'service:shop/orders', env: 'staging', valid_from: '2026-01-05T09:00:00Z', valid_to: null }])
    // The commit time stays the fact's own validity; the environments are where and when it was live.
    expect(fact.valid_from).toBe(rows[0]!.commit_time)
    expect(fact.commit_time).toBe(rows[0]!.commit_time)
    // The utopia contract carries them as qualifiers of the statement.
    const out = path.join(tmpDir(), 'u.jsonl')
    ok('export', ids.orders!, '--out', out, '--format', 'utopia', '--include-names')
    const body = lines(out).find((b) => b.external_id === 'summary:service:shop/orders:tables')!
    expect(body.s[0][5]).toMatchObject({ 'deployed:service:shop/orders:prod': '2026-01-10T09:00:00Z/2026-01-12T09:00:00Z', 'deployed:service:shop/orders:staging': '2026-01-05T09:00:00Z/' })
  })

  it('FR4303 tells a commit that was never deployed ([]) from one nobody can say anything about (null)', () => {
    const c = Catalog.open(d)
    try {
      const all = c.deployments(ids.orders!)
      expect(environmentsOf(all, '3'.repeat(40))).toEqual([])
      expect(environmentsOf([], commits.orders![1]!)).toBeNull()
      // A rollback is a second run of the same commit: two entries, the first closed by the deploy of the other commit.
      expect(environmentsOf(all, commits.orders![0]!)).toEqual([
        { service: 'service:shop/orders', env: 'prod', valid_from: '2026-01-01T09:00:00Z', valid_to: '2026-01-10T09:00:00Z' },
        { service: 'service:shop/orders', env: 'prod', valid_from: '2026-01-12T09:00:00Z', valid_to: null }])
    } finally { c.close() }
  })

  it('FR4304 withholds the environments, counted, unless the allowlist lists the repository and the deployment kind', () => {
    const none = exported('r.jsonl')
    expect(tables(none).fact).not.toHaveProperty('environments')
    expect(none[0]!.withheld.kinds.deployment).toBe(2)
    expect(JSON.stringify(none)).not.toMatch(/2026-01-10|staging|service:shop/)
    const policy = path.join(roots.orders!, '.proofmesh/export.yaml')
    fs.writeFileSync(policy, 'schema_version: "0.1"\nrepositories: [orders]\nkinds: [table]\n')
    const table = exported('t.jsonl')
    expect(tables(table).fact).not.toHaveProperty('environments')
    expect(table[0]!.withheld.kinds.deployment).toBe(2)
    expect(JSON.stringify(table)).not.toMatch(/2026-01-10|staging/)
    fs.writeFileSync(policy, 'schema_version: "0.1"\nrepositories: [orders]\nkinds: [table, deployment]\n')
    const all = exported('d.jsonl')
    expect(tables(all).fact.environments).toHaveLength(2)
    expect(all[0]!.withheld.kinds.deployment).toBeUndefined()
    fs.rmSync(policy)
  })

  it('FR4305 FR4307 a query window uses the commit live during it, more than one when a deploy landed inside, and says when no deploy covers it', () => {
    imports('--source', 'live', '--from', '2026-01-11T00:00:00Z', '--to', '2026-01-11T01:00:00Z')
    imports('--source', 'mixed', '--from', '2026-01-09T00:00:00Z', '--to', '2026-01-11T00:00:00Z')
    const q = queryImports()
    expect(q.imports.live).toMatchObject({ imported: true, known: true, snapshot_commit: commits.orders![1], environments: [
      { service: 'service:shop/orders', env: 'prod', unknown_before: false, commits: [{ commit: commits.orders![1], deployed_at: '2026-01-10T09:00:00Z', matches_snapshot: true }] },
      { service: 'service:shop/orders', env: 'staging', unknown_before: false, commits: [{ commit: commits.orders![1], deployed_at: '2026-01-05T09:00:00Z', matches_snapshot: true }] }] })
    expect(q.imports.mixed.environments[0].commits.map((c: { commit: string; matches_snapshot: boolean }) => [c.commit, c.matches_snapshot])).toEqual([[commits.orders![0], false], [commits.orders![1], true]])
    expect(q.imports.mixed.note).toMatch(/more than one commit/)
    // Before the first deploy the commit is unknown, and the window is not given the commit that went live after it.
    expect(q.imports.early).toMatchObject({ imported: true, known: false, environments: [] })
    expect(q.imports.early.note).toMatch(/No imported deploy is at or before/)
    expect(q.limitations).toMatch(/no known live commit/)
    // A window that opens before a service's first deploy but spans it is partly unknown.
    const c = Catalog.open(d)
    try { expect(liveDuring(c.deployments(ids.orders!), { from: '2025-12-31T00:00:00Z', to: '2026-01-02T00:00:00Z' }, null).environments).toMatchObject([{ env: 'prod', unknown_before: true, commits: [{ commit: commits.orders![0], matches_snapshot: null }] }]) } finally { c.close() }
  })

  describe('FR4306 runtime call observations of a practice site', () => {
    const calls = (from: string, to: string) => {
      const f = write('calls.json', JSON.stringify({ schema_version: '0.4', source: 'otel', window: { from, to }, calls: [{ from: 'src/resilience.ts#guard', to: 'src/clients.ts#getInvoice', count: 500 }] }))
      ok('observe', 'import', ids.gateway!, f)
    }
    const practice = () => {
      const env = tool(d, 'find_practice', { practice: 'circuit-breaker', workspace: 'mesh' })
      expect(check('tools/find_practice.data.schema.json', env.data), JSON.stringify(env.data)).toBeUndefined()
      return (env.data as unknown as FindPracticeData).repositories.find((r) => r.name === 'gateway')!.runtime!
    }

    it('FR4307 gives no live commit while no deploy of the gateway is imported', () => {
      calls('2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')
      expect(practice().deployed).toMatchObject({ imported: false, known: false, environments: [], window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' } })
      expect(practice().deployed!.note).toMatch(/commit live during the window is unknown/)
    })

    it('FR4306 names the commit live during the observation window and whether it is the commit the facts were read from, for find_practice and check_conformance', () => {
      ok('observe', 'import-deploys', 'mesh', write('g.json', JSON.stringify([{ service: 'gateway', env: 'prod', commit: commits.gateway![0], deployed_at: '2025-12-20T00:00:00Z' }, { service: 'gateway', env: 'prod', commit: commits.gateway![1], deployed_at: '2026-01-05T00:00:00Z' }])), '--source', 'gw')
      const r = practice().deployed!
      expect(r).toMatchObject({ imported: true, known: true, snapshot_commit: commits.gateway![1], environments: [{ service: 'service:shop/gateway', env: 'prod', unknown_before: false, commits: [{ commit: commits.gateway![0], matches_snapshot: false }] }] })
      expect(r.note).toMatch(/not the snapshot's commit/)
      const conformance = tool(d, 'check_conformance', { workspace: 'mesh', rule: 'ADR-014' })
      expect(check('tools/check_conformance.data.schema.json', conformance.data), JSON.stringify(conformance.data)).toBeUndefined()
      const g = (conformance.data as unknown as CheckConformanceData).rules[0]!.repositories.find((x) => x.name === 'gateway')!
      expect(g.runtime!.deployed).toMatchObject({ known: true, environments: [{ commits: [{ commit: commits.gateway![0] }] }] })
      // A later window spans the deploy of the snapshot's commit: both commits ran in it.
      calls('2026-01-04T00:00:00Z', '2026-01-06T00:00:00Z')
      expect(practice().deployed!.environments[0]!.commits.map((c) => c.matches_snapshot)).toEqual([false, true])
    })
  })

  it('FR4308 adds catalog migration 0033, a deployment_event table the repository owns', () => {
    const c = Catalog.open(d)
    try {
      expect(c.db.prepare('select max(version) from schema_migration').pluck().get()).toBeGreaterThanOrEqual(33)
      expect(c.db.prepare("select name from sqlite_master where name = 'deployment_event'").pluck().get()).toBe('deployment_event')
    } finally { c.close() }
  })
})
