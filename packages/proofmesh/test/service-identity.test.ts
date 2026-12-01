import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { registryLinks } from '../src/links/index.js'
import { cli, ROOT, tmpDir } from './helpers.js'

const run = (d: string, ...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const lines = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
const write = (root: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text) }

const MAP = `schema_version: "0.1"
services:
  - id: service:shop/orders
    repository: orders
    path: src/Shop.Orders
    workloads: [orders-web]
    telemetry:
      - { namespace: shop, name: orders }
    aliases: [orders-service]
  - id: service:shop/catalog
    repository: orders
    aliases: [catalog-api]
  - id: service:shop/storefront
    repository: storefront
    aliases: [Storefront-Api]
`
const DEPLOYMENT = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: orders-web\nspec:\n  selector:\n    matchLabels:\n      app: orders-web\n  template:\n    metadata:\n      labels:\n        app: orders-web\n    spec:\n      containers:\n        - name: web\n          image: shop/orders:1\n'

/** fixtures/cs-services (storefront calls orders-service and catalog-api; orders lists its callers), with a map declared in orders and a deployment. */
function declared(map = MAP) {
  const d = tmpDir(), a = tmpDir('pm-id-a-'), b = tmpDir('pm-id-b-')
  fs.cpSync(path.join(ROOT, 'fixtures', 'cs-services', 'repo-a'), a, { recursive: true })
  fs.cpSync(path.join(ROOT, 'fixtures', 'cs-services', 'repo-b'), b, { recursive: true })
  write(b, 'deploy/orders.yaml', DEPLOYMENT)
  write(b, '.proofmesh/services.yaml', map)
  for (const args of [['init'], ['repo', 'add', a, '--name', 'storefront'], ['repo', 'add', b, '--name', 'orders'], ['index', a], ['index', b], ['workspace', 'add', 'services', a, b, '--registry', 'orders:.contoso/api-clients.yaml'], ['index', b]]) run(d, ...args)
  return { d, a, b }
}
const linked = (d: string) => /^link file (link_\w+) /.exec(run(d, 'workspace', 'link', 'services'))![1]!
function rowsOf(d: string, id: string, rule: string) {
  const db = new Database(path.join(d, 'links', `${id}.db`), { readonly: true })
  try {
    const names = new Map((db.prepare('select repository_id, name from member').all() as Array<{ repository_id: string; name: string }>).map((m) => [m.repository_id, m.name]))
    return (db.prepare('select * from link where rule = ? order by source_symbol_id, id').all(rule) as Array<Record<string, any>>).map((r) => ({ source: r.source_symbol_id as string, target: r.target_repository_id ? names.get(r.target_repository_id)! : null, confidence: r.confidence as number, resolution: r.resolution as string, reason: r.reason as string | null, detail: r.detail ? JSON.parse(r.detail) : null }))
  } finally { db.close() }
}

describe('FR3110 FR3111 FR3112 FR3113 FR3114 FR3115 a declared service identity map', () => {
  it('FR3110 a declared name is resolved through the map and wins over name matching; an undeclared name still falls back to it', () => {
    const { d } = declared()
    const id = linked(d)
    const named = rowsOf(d, id, 'service_name')
    // orders-service: 0.7 by name matching without the map, 1 declared. catalog-api: no match without the map, declared into the monorepo that holds it.
    expect(named.map((r) => [r.target, r.confidence, r.resolution, r.detail])).toEqual(expect.arrayContaining([['orders', 1, 'resolved', { services: ['service:shop/orders'] }], ['orders', 1, 'resolved', { services: ['service:shop/catalog'] }]]))
    expect(named.filter((r) => r.confidence === 0.7)).toEqual([])
    const registry = rowsOf(d, id, 'service_registry')
    // Storefront-Api matched at 0.8 as a service name, 1 declared; `reporting` is declared nowhere and stays a boundary.
    expect(registry.map((r) => [r.source.split('#')[1], r.target, r.confidence, r.resolution])).toEqual([['Storefront-Api', 'orders', 1, 'resolved'], ['reporting', null, 1, 'unresolved'], ['storefront-web', 'orders', 1, 'resolved']])
  }, 300000)

  it('FR3110 a name two services declare is a candidate, never a pick, and a changed map seals a new link file', () => {
    const { d, b } = declared()
    const before = linked(d)
    write(b, '.proofmesh/services.yaml', MAP.replace('aliases: [catalog-api]', 'aliases: [catalog-api, orders-service]'))
    run(d, 'index', b)
    const after = linked(d)
    expect(after).not.toBe(before)
    const dup = rowsOf(d, after, 'service_name').filter((r) => r.detail?.services.length === 2)
    expect(dup.length).toBeGreaterThan(0)
    expect(dup.every((r) => r.resolution === 'candidate' && r.reason === 'ambiguous')).toBe(true)
    const checked = cli(['--data-dir', d, 'services', 'check', 'services'])
    expect(checked.status).toBe(1)
    expect(checked.stdout).toMatch(/name_clash: the name orders-service is declared by more than one service \[service:shop\/catalog, service:shop\/orders\]/)
  }, 300000)

  it('FR3110 a registry entry resolves through the map without a workspace', () => {
    const members = [{ repository_id: 'r1', name: 'orders', registry: { path: 'c.yaml', entries: [{ name: 'Shopfront' }] } }, { repository_id: 'r2', name: 'storefront' }]
    const services = { digest: 'x', services: [{ id: 'service:shop/web', repository: 'storefront', path: '.', workloads: [], telemetry: [], clients: [], aliases: ['Shopfront'], declared_in: 'orders' }] }
    expect(registryLinks(members, services).map((l) => [l.source_repository_id, l.targets.map((t) => t.confidence), l.detail])).toEqual([['r2', [1], { services: ['service:shop/web'] }]])
    expect(registryLinks(members).map((l) => [l.source_repository_id, l.targets.length])).toEqual([['r1', 0]])
  })

  it('FR3111 FR3112 services check lists telemetry names it cannot map, unknown_service and clashes, and never merges by similarity', () => {
    const { d, b } = declared(MAP.replace('aliases: [catalog-api]', 'telemetry:\n      - { namespace: shop, name: orders }\n    aliases: [catalog-api]'))
    const span = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), startTimeUnixNano: '1', endTimeUnixNano: '2' }
    const resource = (attributes: Array<[string, string]>, spans = 1) => ({ resource: { attributes: attributes.map(([key, stringValue]) => ({ key, value: { stringValue } })) }, scopeSpans: [{ spans: Array(spans).fill(span) }] })
    const otlp = path.join(tmpDir(), 'traces.json')
    fs.writeFileSync(otlp, JSON.stringify({ resourceSpans: [
      resource([['service.name', 'checkout'], ['service.namespace', 'shop']], 3),
      resource([['service.name', 'orders']]),
      resource([['service.name', 'orders'], ['service.namespace', 'shop']]),
      resource([['service.name', 'unknown_service:java']]),
      resource([['telemetry.sdk.language', 'go']]),
    ] }))
    const r = cli(['--data-dir', d, 'services', 'check', 'services', otlp])
    expect(r.status, r.stderr).toBe(1)
    expect(r.stdout).toMatch(/3 services declared across 2 repositories/)
    expect(r.stdout).toMatch(/clash: shop\/orders \(1 spans\) is declared by service:shop\/catalog, service:shop\/orders/)
    expect(r.stdout).toMatch(/unmapped: orders \(1 spans\): for review/)
    expect(r.stdout).toMatch(/unmapped: shop\/checkout \(3 spans\): for review/)
    expect(r.stdout).toMatch(/unknown_service: unknown_service:java \(1 spans\)/)
    expect(r.stdout).toMatch(/unknown_service: unknown_service \(1 spans\)/)
    expect(r.stdout).toMatch(/0 mapped, 2 unmapped, 2 unknown_service, 1 clashes/)
    // With the clash gone only the exact (namespace, name) pair maps, to the repository that holds the service.
    write(b, '.proofmesh/services.yaml', MAP)
    run(d, 'index', b)
    const ok = JSON.parse(run(d, 'services', 'check', 'services', otlp, '--json'))
    expect(ok.findings).toEqual([])
    expect(ok.telemetry[0].mapped).toEqual([{ namespace: 'shop', name: 'orders', spans: 1, service: 'service:shop/orders', repository: 'orders' }])
    expect(ok.telemetry[0].unmapped.map((u: any) => u.name)).toEqual(['orders', 'checkout'])
  }, 300000)

  it('FR3111 a declaration naming a repository that is not there, a path that does not exist or a place another service holds is reported', () => {
    const { d } = declared(`schema_version: "0.1"
services:
  - { id: "service:shop/ghost", repository: nowhere }
  - { id: "service:shop/lost", repository: orders, path: src/Missing }
  - { id: "service:shop/a", repository: storefront, path: src }
  - { id: "service:shop/b", repository: storefront, path: src }
`)
    const r = cli(['--data-dir', d, 'services', 'check', 'services'])
    expect(r.status).toBe(1)
    expect(r.stdout).toMatch(/unknown_repository: nowhere is not a repository in scope \[service:shop\/ghost\]/)
    expect(r.stdout).toMatch(/missing_path: src\/Missing is not a directory of orders \[service:shop\/lost\]/)
    expect(r.stdout).toMatch(/shared_location: storefront:src holds more than one service \[service:shop\/a, service:shop\/b\]/)
    // The same service in two repositories, a name outside the schema and a file that is not a map are refused.
    const { d: d2, a } = declared()
    write(a, '.proofmesh/services.yaml', 'schema_version: "0.1"\nservices:\n  - { id: "service:shop/orders", repository: orders }\n')
    run(d2, 'index', a)
    expect(cli(['--data-dir', d2, 'services', 'check', 'services']).stderr).toMatch(/service:shop\/orders is declared in (?:orders and in storefront|storefront and in orders): a service is declared once/)
    write(a, '.proofmesh/services.yaml', 'schema_version: "0.1"\nservices:\n  - { id: orders, repository: orders }\n')
    run(d2, 'index', a)
    expect(cli(['--data-dir', d2, 'services', 'check', 'services']).stderr).toMatch(/storefront: \.proofmesh\/services\.yaml: \/services\/0\/id must match pattern/)
  }, 300000)

  it('FR3113 FR3114 the entity export keys a declared service, its workloads and the links it resolves by the canonical id', () => {
    const { d } = declared()
    linked(d)
    const out = path.join(tmpDir(), 'e.jsonl'), u = path.join(tmpDir(), 'u.jsonl')
    run(d, 'export', 'orders', '--format', 'entities', '--workspace', 'services', '--include-names', '--out', out)
    const all = lines(out).slice(1)
    const byKey = new Map(all.map((r) => [r.key as string, r]))
    expect(byKey.get('service:shop/orders')).toMatchObject({ kind: 'service', path: 'src/Shop.Orders', repository: 'orders' })
    expect(byKey.has('service:shop/catalog')).toBe(true)
    expect(byKey.has('service:shop/storefront')).toBe(false)
    expect([...byKey.keys()].some((k) => k.startsWith('workload:service:shop/orders:') && k.endsWith('orders-web'))).toBe(true)
    expect([...byKey.keys()].some((k) => k.startsWith('workload:orders:'))).toBe(false)
    const links = all.filter((r) => r.kind === 'link' && r.rule === 'service_name')
    expect(links.map((l) => l.to).sort()).toEqual(['service:shop/catalog', 'service:shop/orders'])
    run(d, 'export', 'orders', '--format', 'utopia', '--workspace', 'services', '--include-names', '--out', u)
    expect(lines(u).find((b) => b.external_id === 'service:shop/orders')!.s[0].slice(1, 4)).toEqual(['service:shop/orders', 'belongs to', 'repository:orders'])
  }, 300000)
})
