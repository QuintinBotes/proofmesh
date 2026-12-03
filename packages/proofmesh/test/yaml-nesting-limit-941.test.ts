import { createRequire } from 'node:module'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #941: synthetic manifests, expectations hand-written. FR9880 to FR9884 are the spec entries.
// The root map and `metadata` are two levels, so a value nested `n` levels under `metadata.deep` is 2 + n deep: 198 is the limit of 200, 199 is past it.
const nest = (n: number) => `${'{a: '.repeat(n)}x${'}'.repeat(n)}`
const deployment = (name: string, n = 0) => `apiVersion: apps/v1
kind: Deployment
metadata: {name: ${name}${n ? `, deep: ${nest(n)}` : ''}}
spec:
  template:
    spec:
      containers:
        - name: ${name}
          image: registry.x.test/shop/${name}:1
`
type FileRow = { disposition: string; disposition_detail: string | null; capabilities: string }
const file = (db: Parameters<Parameters<typeof withSnapshot>[1]>[0], p: string) => db.prepare('select disposition, disposition_detail, capabilities from file where path = ?').get(p) as FileRow
const workloads = (db: Parameters<Parameters<typeof withSnapshot>[1]>[0], p: string) => (db.prepare("select s.name from symbol s join file f on f.id = s.file_id where f.path = ? and s.kind = 'workload' order by s.start_byte").all(p) as Array<{ name: string }>).map((r) => r.name)

describe('FR9880 FR9881 FR9882 YAML past the nesting limit is not invalid_yaml', () => {
  it('FR9880 FR9881 a document nested past the limit is unread with nesting_limit, naming the limit; the other documents of the file keep their facts', async () => {
    const { dataDir } = await indexedRepo({ 'k8s/mixed.yaml': [deployment('first'), deployment('deep', 199), deployment('last')].join('---\n') })
    withSnapshot(dataDir, (db) => {
      const f = file(db, 'k8s/mixed.yaml')
      expect([f.disposition, JSON.parse(f.capabilities).symbols]).toEqual(['indexed', 'partial'])
      expect(f.disposition_detail).toMatch(/^nesting_limit:document 2: line \d+: nesting is deeper than 200 levels$/)
      expect(workloads(db, 'k8s/mixed.yaml')).toEqual(['first', 'last'])
    })
  }, 240000)

  it('FR9880 a document at exactly the limit is read', async () => {
    const { dataDir } = await indexedRepo({ 'k8s/edge.yaml': deployment('edge', 198) })
    withSnapshot(dataDir, (db) => {
      expect(file(db, 'k8s/edge.yaml').disposition).toBe('indexed')
      expect(workloads(db, 'k8s/edge.yaml')).toEqual(['edge'])
    })
  }, 240000)

  it('FR9880 a file whose only document is past the limit fails with nesting_limit, never invalid_yaml', async () => {
    const { dataDir } = await indexedRepo({ 'k8s/deep.yaml': deployment('deep', 199), 'docker-compose.yml': `services:\n  web:\n    image: registry.x.test/shop/web:1\n    x-deep: ${nest(199)}\n` })
    withSnapshot(dataDir, (db) => {
      for (const p of ['k8s/deep.yaml', 'docker-compose.yml']) {
        const f = file(db, p)
        expect([f.disposition, f.disposition_detail], p).toEqual(['failed', expect.stringMatching(/^nesting_limit:line \d+: nesting is deeper than 200 levels$/)])
      }
    })
  }, 240000)

  it('FR9882 text that is not YAML is still invalid_yaml', async () => {
    const { dataDir } = await indexedRepo({ 'k8s/broken.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: [torn\nspec: {\n' })
    withSnapshot(dataDir, (db) => {
      const f = file(db, 'k8s/broken.yaml')
      expect(f.disposition).toBe('failed')
      expect(f.disposition_detail).toMatch(/^invalid_yaml:line \d+: /)
    })
  }, 240000)
})

describe('FR9883 the build adapter is at least 0.3.6', () => {
  it('FR9883 the build adapter reports 0.3.6 or later', () => {
    const dist = path.dirname(createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax'))
    const out = spawnSync(process.execPath, [path.join(dist, 'build.mjs')], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspace: dist, files: [] } }) + '\n', encoding: 'utf8', timeout: 20000 })
    const [a, b, c] = (JSON.parse(out.stdout.split('\n')[0]!) as { result: { adapter: { version: string } } }).result.adapter.version.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c!).toBeGreaterThanOrEqual(3006)
  })
})
