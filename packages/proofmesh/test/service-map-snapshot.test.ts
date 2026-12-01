import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { openSnapshot } from '../src/meshstore/snapshot.js'
import { cli, tmpDir } from './helpers.js'

// A synthetic monorepo: two declared services under services/, one endpoint-bearing app each, a third declared for a repository that is not this one.
const tsconfig = JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true }, include: ['services'] })
const app = (...routes: string[]) => `import { Hono } from 'hono'\nconst app = new Hono()\n${routes.map((r) => `app.get('${r}', (c) => c.json(1))`).join('\n')}\nexport default app\n`
const MAP = `schema_version: "0.1"
services:
  - id: service:shop/orders
    repository: mono
    path: services/orders
    telemetry:
      - { namespace: shop, name: orders }
  - id: service:shop/billing
    repository: mono
    path: services/billing
    telemetry:
      - { namespace: shop, name: billing }
  - id: service:shop/ledger
    repository: elsewhere
    telemetry:
      - { namespace: shop, name: ledger }
`
const git = (repo: string, ...args: string[]) => { const r = spawnSync('git', ['-C', repo, '-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], { encoding: 'utf8' }); expect(r.status, r.stderr).toBe(0); return r.stdout.trim() }
const lines = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)

let d: string, root: string, id: string, commit: string
const run = (...args: string[]) => cli(['--data-dir', d, ...args])
const ok = (...args: string[]) => { const r = run(...args); expect(r.status, r.stderr).toBe(0); return r.stdout }
const exported = (name: string, ...flags: string[]) => { const out = path.join(tmpDir(), name); ok('export', id, '--out', out, '--format', 'entities', ...flags); return lines(out) }
// The four structural counts; the practice facts (#595) are checked in export-entities.test.ts.
const summaries = (rows: Array<Record<string, any>>) => rows.filter((r) => r.kind === 'summary' && !r.fact.detector_version)
const write = (file: string, text: string) => { const f = path.join(tmpDir(), file); fs.writeFileSync(f, text); return f }
const otlp = (...resources: Array<Array<[string, string]>>) => write('queries.json', JSON.stringify({ resourceSpans: resources.map((attributes, i) => ({
  resource: { attributes: attributes.map(([key, stringValue]) => ({ key, value: { stringValue } })) },
  scopeSpans: [{ spans: [{ traceId: String(i + 1).repeat(32), spanId: String(i + 1).repeat(16), startTimeUnixNano: '1000000000', endTimeUnixNano: '1002000000', attributes: [{ key: 'db.statement', value: { stringValue: 'select id from orders' } }] }] }],
})) }))

describe('FR4900 FR4901 FR4902 FR4903 FR4904 FR4905 FR4906 the service identity map from the snapshot, in query imports and in per-service summary facts', () => {
  beforeAll(async () => {
    d = tmpDir(); initDataDir(d)
    root = tmpDir('pm-mono-')
    const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text) }
    put('tsconfig.json', tsconfig)
    put('services/orders/src/app.ts', app('/orders', '/orders/:id'))
    put('services/billing/src/app.ts', app('/invoices'))
    put('.proofmesh/services.yaml', MAP)
    git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'one')
    commit = git(root, 'rev-parse', 'HEAD')
    const c = Catalog.open(d); id = c.addRepository(root, 'mono').id; c.close()
    await indexRepository(d, id)
  }, 300000)

  it('FR4900 keeps the file in the snapshot and reads the map from it: an edit changes no answer until the repository is indexed again', async () => {
    const c = Catalog.open(d)
    try {
      const db = openSnapshot(c, c.currentSnapshot(id)!)
      try { expect(db.prepare("select disposition, content_hash is not null as kept from file where path = '.proofmesh/services.yaml'").get()).toEqual({ disposition: 'indexed', kept: 1 }) } finally { db.close() }
    } finally { c.close() }
    // `elsewhere` is no registered repository, so the check exits 1 for that finding; its JSON is the answer read here.
    const checked = () => JSON.parse(run('services', 'check', 'mono', '--json').stdout) as { digest: string; services: number }
    const digest = () => checked().digest
    const before = digest()
    fs.writeFileSync(path.join(root, '.proofmesh/services.yaml'), MAP.replace('repository: elsewhere', 'repository: elsewhere\n    aliases: [ledger-api]'))
    expect(digest()).toBe(before)
    await indexRepository(d, id)
    expect(digest()).not.toBe(before)
    // A broken file in the tree is not read either, until it is indexed.
    fs.writeFileSync(path.join(root, '.proofmesh/services.yaml'), 'services: [')
    expect(checked().services).toBe(3)
    ok('index', root)
    expect(run('services', 'check', 'mono').stderr).toMatch(/\.proofmesh\/services\.yaml/)
    fs.writeFileSync(path.join(root, '.proofmesh/services.yaml'), MAP)
    await indexRepository(d, id)
  }, 300000)

  it('FR4901 a repository with no snapshot has no map to read, and says so', () => {
    const fresh = tmpDir('pm-unindexed-')
    fs.writeFileSync(path.join(fresh, 'a.ts'), 'export const a = 1\n')
    ok('repo', 'add', fresh, '--name', 'unindexed')
    const r = run('services', 'check', 'unindexed')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/no published snapshot for unindexed/)
  })

  it('FR4902 import-queries maps the span service names through the map and says which belong to another repository, are undeclared or unknown_service', () => {
    const file = otlp([['service.name', 'orders'], ['service.namespace', 'shop']], [['service.name', 'ledger'], ['service.namespace', 'shop']], [['service.name', 'checkout']], [['telemetry.sdk.language', 'go']])
    const out = ok('observe', 'import-queries', 'mono', file, '--format', 'otlp-json', '--source', 'traces')
    expect(out).toMatch(/service names: 2 mapped, 1 not in the service map, 1 unknown_service, 0 clashes/)
    expect(out).toMatch(/shop\/orders \(1 spans\) -> service:shop\/orders\n/)
    expect(out).toMatch(/shop\/ledger \(1 spans\) -> service:shop\/ledger: declared for elsewhere, not mono/)
    expect(out).toMatch(/unmapped: checkout \(1 spans\): for review/)
    expect(out).toMatch(/unknown_service: unknown_service \(1 spans\)/)
    // Only a file with service names can be checked: another format says nothing of services.
    expect(ok('observe', 'import-queries', 'mono', fs.existsSync(file) ? write('slow.log', '2026-01-01 00:00:00 UTC [1] LOG:  duration: 5.0 ms  statement: select 1 from t\n') : file, '--format', 'slow-log', '--source', 'slow')).not.toMatch(/service names/)
  }, 300000)

  it('FR4902 a service map that is invalid in the snapshot stops an OTLP query import before anything is stored', async () => {
    const other = tmpDir('pm-badmap-')
    fs.mkdirSync(path.join(other, '.proofmesh'))
    fs.writeFileSync(path.join(other, '.proofmesh/services.yaml'), 'schema_version: "0.1"\nservices:\n  - { id: "service:shop/orders", repository: other }\n')
    fs.writeFileSync(path.join(other, 'a.ts'), 'export const a = 1\n')
    const c = Catalog.open(d); const o = c.addRepository(other, 'other'); c.addToWorkspace('shop', [id, o.id], 'test'); c.close()
    await indexRepository(d, o.id)
    const r = run('observe', 'import-queries', 'mono', otlp([['service.name', 'orders']]), '--format', 'otlp-json', '--source', 'refused')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/service:shop\/orders is declared in (?:mono and in other|other and in mono): a service is declared once/)
    expect(ok('observe', 'list', 'mono')).not.toMatch(/refused/)
  }, 300000)

  it('FR4903 keys the summary facts per declared service, over the files under its path, and none for the repository', () => {
    const rows = exported('services.jsonl', '--include-names')
    const facts = summaries(rows)
    expect(facts.map((r) => r.key).sort()).toEqual(['billing', 'orders'].flatMap((s) => ['channels_consumed', 'channels_published', 'endpoints_exposed', 'tables'].map((p) => `summary:service:shop/${s}:${p}`)).sort())
    const endpoints = Object.fromEntries(facts.filter((r) => r.name === 'endpoints_exposed').map((r) => [r.fact.service, r.fact.value]))
    expect(endpoints).toEqual({ 'service:shop/orders': 2, 'service:shop/billing': 1 })
    const orders = facts.find((r) => r.key === 'summary:service:shop/orders:endpoints_exposed')!
    expect(JSON.parse(orders.fact.evidence).arguments).toMatchObject({ kinds: ['endpoint'], path_prefix: 'services/orders' })
    // The same fact of another service is another fact: the id names the service.
    expect(new Set(facts.map((r) => r.fact.fact_id)).size).toBe(facts.length)
    // The utopia contract makes the service the subject of its facts.
    const out = path.join(tmpDir(), 'u.jsonl')
    ok('export', id, '--out', out, '--format', 'utopia', '--include-names')
    const body = lines(out).find((b) => b.external_id === 'summary:service:shop/orders:endpoints_exposed')!
    expect(body.e).toEqual([['service:shop/orders', 'service', true]])
    expect(body.s[0].slice(0, 5)).toEqual([null, 'service:shop/orders', 'endpoints exposed', null, '2'])
  })

  it('FR4904 gives each service the deployment environments of its own events, and FR4905 keeps the redaction: an allowlist edited after the index applies at once, and a service id leaves only with the service kind', () => {
    const events = write('deploys.json', JSON.stringify([
      { service: 'service:shop/orders', env: 'prod', commit, deployed_at: '2026-01-10T09:00:00Z' },
      { service: 'billing', env: 'staging', commit, deployed_at: '2026-01-05T09:00:00Z' },
    ]))
    ok('observe', 'import-deploys', 'mono', events, '--source', 'ci')
    const env = (rows: Array<Record<string, any>>, service: string) => summaries(rows).find((r) => r.key === `summary:${service}:tables`)!.fact.environments
    const rows = exported('env.jsonl', '--include-names')
    expect(env(rows, 'service:shop/orders')).toEqual([{ service: 'service:shop/orders', env: 'prod', valid_from: '2026-01-10T09:00:00Z', valid_to: null }])
    expect(env(rows, 'service:shop/billing')).toEqual([{ service: 'service:shop/billing', env: 'staging', valid_from: '2026-01-05T09:00:00Z', valid_to: null }])

    // Counts only (no allowlist): the repository as a whole, called by its catalog id, with no service name and no environments.
    const counts = summaries(exported('counts.jsonl'))
    expect(counts.map((r) => r.key).sort()).toEqual(['channels_consumed', 'channels_published', 'endpoints_exposed', 'tables'].map((p) => `summary:${id}:${p}`).sort())
    expect(counts.every((r) => r.fact.service === undefined && !('environments' in r.fact))).toBe(true)
    expect(counts.find((r) => r.name === 'endpoints_exposed')!.fact.value).toBe(3)
    // A repository named with the endpoint kind only: its name leaves, a service id (and the deployments) do not, and are counted.
    const policy = path.join(root, '.proofmesh/export.yaml')
    fs.writeFileSync(policy, JSON.stringify({ schema_version: '0.1', repositories: ['mono'], kinds: ['endpoint'] }))
    const redacted = exported('redacted.jsonl')
    expect(summaries(redacted).map((r) => r.key).sort()).toEqual(['channels_consumed', 'channels_published', 'endpoints_exposed', 'tables'].map((p) => `summary:mono:${p}`).sort())
    expect(JSON.stringify(redacted)).not.toMatch(/service:shop|shop\/(orders|billing)/)
    expect(redacted[0]!.withheld.kinds).toMatchObject({ service: 2, deployment: 2 })
    fs.rmSync(policy)
  }, 300000)
})
