import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { snapshotFile } from '../src/meshstore/snapshot.js'
import { parseClients } from '../src/indexer/clients.js'
import { check } from '../src/core/schemas.js'
import { cli, expectedFor, ROOT, tmpDir } from './helpers.js'

// #622: in-house HTTP and messaging wrappers declared in .proofmesh/clients.yaml become the facts the built-in rules make, and the links.
const EXPECTED = expectedFor('declared-clients')
const ro = (file: string) => new Database(file, { readonly: true, fileMustExist: true })
const run = (d: string, ...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout }

/** The two fixture repositories, indexed into one data directory and grouped into a workspace. */
function workspace() {
  const d = tmpDir(), dir = { storefront: tmpDir('pm-dc-storefront-'), billing: tmpDir('pm-dc-billing-') }
  for (const name of ['storefront', 'billing'] as const) fs.cpSync(path.join(ROOT, 'fixtures', 'declared-clients', name), dir[name], { recursive: true })
  run(d, 'init')
  for (const name of ['storefront', 'billing'] as const) { run(d, 'repo', 'add', dir[name], '--name', name); run(d, 'index', dir[name]) }
  run(d, 'workspace', 'add', 'shop', dir.storefront, dir.billing)
  return { d, dir }
}
const snapshot = (d: string, repository: string) => { const c = Catalog.open(d); try { const r = c.repositories().find((x) => x.name === repository)!; return snapshotFile(c, c.currentSnapshot(r.id)!) } finally { c.close() } }
const order = (a: object, b: object) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)

/** What a snapshot says about declared wrappers: every framework fact of the four relationship types, with the rule that made it. */
function facts(d: string, repository: string) {
  const db = ro(snapshot(d, repository))
  const rows = (db.prepare(`select a.type, a.resolution, a.reason, s.qualified_name as "from", t.qualified_name as "to", a.detail from assertion a left join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id
    where a.origin = 'framework_adapter' and a.type in ('calls_service', 'dispatches_to', 'publishes', 'consumes')`).all() as Array<{ type: string; resolution: string; reason: string | null; from: string; to: string | null; detail: string }>)
    .map((r) => { const { rule, why } = JSON.parse(r.detail) as { rule: string; why?: string }; return { type: r.type, from: r.from, to: r.to, resolution: r.resolution, rule, ...(why ? { why } : {}) } })
  db.close()
  return rows.sort(order)
}

function links(d: string, id: string) {
  const db = ro(path.join(d, 'links', `${id}.db`))
  const members = db.prepare('select repository_id, snapshot_id, name from member').all() as Array<{ repository_id: string; snapshot_id: string; name: string }>
  const name = (repo: string | null, sym: string | null) => {
    if (!repo || !sym) return null
    const s = ro(snapshot(d, members.find((m) => m.repository_id === repo)!.name))
    try { return (s.prepare('select qualified_name from symbol where id = ?').get(sym) as { qualified_name: string }).qualified_name } finally { s.close() }
  }
  const rows = (db.prepare('select * from link').all() as Array<Record<string, string | number | null>>).map((r) => ({
    type: r.type as string, rule: r.rule as string, declared_by: r.detail ? (JSON.parse(r.detail as string) as { declared_by?: string }).declared_by ?? null : null,
    source_repository: members.find((m) => m.repository_id === r.source_repository_id)!.name, source: name(r.source_repository_id as string, r.source_symbol_id as string),
    target_repository: r.target_repository_id ? members.find((m) => m.repository_id === r.target_repository_id)!.name : null, resolution: r.resolution as string,
  }))
  db.close()
  return rows.sort(order)
}

describe('#622 declared in-house HTTP and messaging wrappers (fixtures/declared-clients)', () => {
  let d: string, dir: { storefront: string; billing: string }
  beforeAll(() => { ({ d, dir } = workspace()) }, 600000)

  it('FR3121 FR3124 a declared C# and TypeScript call, and a named Refit client, make the facts a built-in client makes, each citing its declaring rule, as written by hand', () => {
    expect(facts(d, 'storefront')).toEqual([...EXPECTED.facts.storefront].sort(order))
    expect(facts(d, 'billing')).toEqual([...EXPECTED.facts.billing].sort(order))
  }, 300000)

  it('FR3122 a declared value that is not a constant is counted unresolved with its reason, never guessed', () => {
    const open = [...facts(d, 'storefront'), ...facts(d, 'billing')].filter((f) => f.resolution === 'unresolved')
    expect(open.length).toBe(EXPECTED.unresolved)
    for (const f of open) expect(f.why, `${f.type} ${f.from}`).toMatch(/is not known|Refit|not a compile-time constant/)
  })

  it('FR3123 workspace link makes calls_endpoint, calls_service and messages links from declared sites, each citing the declaring rule', () => {
    const out = run(d, 'workspace', 'link', 'shop')
    const id = /^link file (link_\w+) sealed/.exec(out)![1]!
    expect(links(d, id)).toEqual([...EXPECTED.links].sort(order))
  }, 300000)

  it('FR3122 FR3123 an environment prefix does not keep a publisher from its consumer, and a shared event type name is the channel', () => {
    const id = /link_\w+/.exec(run(d, 'workspace', 'link', 'shop'))![0]
    const matched = links(d, id).filter((l) => l.type === 'messages' && l.resolution === 'resolved').map((l) => `${l.source_repository}:${l.source}`).sort()
    expect(matched).toEqual(['billing:PaymentCaptured', 'storefront:kafka:orders.placed', 'storefront:kafka:stock-low', 'storefront:kafka:stock-reserved'])
  })

  it('FR3120 the declarations are part of snapshot identity: editing the file indexes again, and a file that is not valid is refused', () => {
    const before = snapshot(d, 'billing')
    const file = path.join(dir.billing, '.proofmesh', 'clients.yaml')
    const text = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, text.replace('name: bus-publish\n', 'name: bus-publish-event\n'))
    run(d, 'index', dir.billing)
    expect(snapshot(d, 'billing')).not.toBe(before)
    expect(facts(d, 'billing').some((f) => f.rule === 'declared:bus-publish-event')).toBe(true)
    fs.writeFileSync(file, 'schema_version: "0.1"\nclients:\n  - name: broken\n    kind: publish\n    match: { method: publish }\n')
    const refused = cli(['--data-dir', d, 'index', dir.billing])
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toMatch(/is not a clients file 0\.1/)
    fs.writeFileSync(file, text)
  }, 300000)

  it('FR3120 a clients file registered for a repository applies as its own file does, and its own rule of the same name wins', () => {
    const shared = path.join(tmpDir(), 'shared.yaml')
    fs.writeFileSync(shared, 'schema_version: "0.1"\nclients:\n  - name: shared-send\n    kind: http\n    match: { type: acmeHttp, method: send }\n    service: { arg: 0 }\n  - name: bus-publish\n    kind: publish\n    match: { type: EventBus, method: publish }\n    channel: shadowed\n')
    expect(run(d, 'repo', 'clients', 'billing', shared)).toContain('clients registered for billing')
    run(d, 'index', dir.billing)
    const made = facts(d, 'billing')
    expect(made.filter((f) => f.rule === 'declared:shared-send' && f.resolution === 'resolved').length).toBe(2)
    expect(made.some((f) => f.to === 'PaymentCaptured' && f.rule === 'declared:bus-publish')).toBe(true)
    expect(made.some((f) => f.to === 'shadowed')).toBe(false)
    expect(run(d, 'repo', 'clients', 'billing')).toContain('"shared-send"')
    expect(run(d, 'repo', 'clients', 'billing', '--clear')).toContain('cleared')
    run(d, 'index', dir.billing)
    expect(facts(d, 'billing').some((f) => f.rule === 'declared:shared-send')).toBe(false)
  }, 300000)

  it('FR3120 FR3125 the schema refuses a client that names no site, a channel without a channel, a service on a publisher and a capture that is no regular expression', () => {
    const file = (clients: unknown) => ({ schema_version: '0.1', clients })
    const site = { name: 'a', kind: 'http', match: { method: 'send' } }
    expect(check('clients/0.1.schema.json', file([{ ...site, path: { arg: 0 } }]))).toBeUndefined()
    expect(check('clients/0.1.schema.json', file([site]))).toBeDefined()
    expect(check('clients/0.1.schema.json', file([{ ...site, kind: 'publish', path: '/x' }]))).toBeDefined()
    expect(check('clients/0.1.schema.json', file([{ ...site, service: 'x', channel: 'y' }]))).toBeDefined()
    expect(check('clients/0.1.schema.json', file([{ ...site, service: { arg: 0, type_argument: 0 } }]))).toBeDefined()
    expect(check('clients/0.1.schema.json', file([{ ...site, service: { const: 'x', via: { member: 'm' } } }]))).toBeDefined()
    expect(check('clients/0.1.schema.json', file([{ ...site, match: {}, service: 'x' }]))).toBeDefined()
    expect(() => parseClients('schema_version: "0.1"\nclients:\n  - { name: a, kind: http, match: { method: s }, service: { arg: 0, capture: "(" } }\n', 'x')).toThrow(/not a regular expression/)
    expect(() => parseClients('schema_version: "0.1"\nclients:\n  - { name: a, kind: http, match: { method: s }, service: x }\n  - { name: a, kind: http, match: { method: t }, service: y }\n', 'x')).toThrow(/two clients are named a/)
  })
})
