import { createRequire } from 'node:module'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #940: expectations are hand-written from the synthetic catalog below. FR9870 to FR9873 are the spec entries.
const CATALOG = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: web
  title: Web Shop
spec: {type: service, lifecycle: production, owner: team}
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: settlement-v1
  title: Settlement.v1
spec: {type: openapi, lifecycle: production, owner: team}
---
apiVersion: backstage.io/v1alpha1
kind: System
metadata: {name: payments, title: "Payments, the System"}
spec: {owner: team}
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata: {name: db, title: Ledger DB}
spec: {type: database, owner: team}
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata: {name: team, title: The Team}
spec: {type: team}
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata: {name: untitled-v1}
spec: {type: openapi, owner: team}
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata: {name: listed-v1, title: [a, b]}
spec: {type: openapi, owner: team}
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata: {name: mapped-v1, title: {a: b}}
spec: {type: openapi, owner: team}
`

describe('FR9870 FR9871 FR9872 a Backstage entity carries its literal metadata.title', () => {
  it('FR9870 a literal title is the signature field title, as written, for Component, API, System, Resource and Group', async () => {
    const { dataDir } = await indexedRepo({ 'catalog-info.yaml': CATALOG })
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select qualified_name, signature from symbol where kind in ('service', 'team', 'resource') order by start_line").all() as Array<{ qualified_name: string; signature: string }>
      const title = (s: string) => /title: (.*)$/.exec(s)?.[1]
      expect(rows.map((r) => [r.qualified_name, title(r.signature)])).toEqual([
        ['component:default/web', 'Web Shop'],
        ['api:default/settlement-v1', 'Settlement.v1'],
        ['system:default/payments', 'Payments, the System'],
        ['resource:default/db', 'Ledger DB'],
        ['group:default/team', 'The Team'],
        ['api:default/untitled-v1', undefined],
        ['api:default/listed-v1', undefined],
        ['api:default/mapped-v1', undefined],
      ])
    })
  }, 240000)

  it('FR9871 FR9872 an entity without a title records none (its name is not copied), and a title that is no plain scalar is not guessed', async () => {
    const { dataDir } = await indexedRepo({ 'catalog-info.yaml': CATALOG })
    withSnapshot(dataDir, (db) => {
      const sigs = Object.fromEntries((db.prepare("select name, signature from symbol where name in ('untitled-v1', 'listed-v1', 'mapped-v1')").all() as Array<{ name: string; signature: string }>).map((r) => [r.name, r.signature]))
      expect(sigs).toEqual({ 'untitled-v1': 'kind: API; type: openapi; location: .', 'listed-v1': 'kind: API; type: openapi; location: .', 'mapped-v1': 'kind: API; type: openapi; location: .' })
    })
  }, 240000)
})

describe('FR9873 the build adapter is at least 0.3.5', () => {
  it('FR9873 the build adapter reports 0.3.5 or later', () => {
    const dist = path.dirname(createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax'))
    const out = spawnSync(process.execPath, [path.join(dist, 'build.mjs')], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspace: dist, files: [] } }) + '\n', encoding: 'utf8', timeout: 20000 })
    const [a, b, c] = (JSON.parse(out.stdout.split('\n')[0]!) as { result: { adapter: { version: string } } }).result.adapter.version.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c!).toBeGreaterThanOrEqual(3005)
  })
})
