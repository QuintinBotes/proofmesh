import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, withSnapshot } from './helpers.js'

// fixtures/deploy-manifests (see its PROVENANCE.md). FR9830 to FR9832 and FR9834 to FR9836 are traced to this file in policy/traceability.json, and FR9833 and FR9837 are the traceability entries and changelog lines.
let indexed: Promise<string> | undefined
const fixture = () => (indexed ??= indexedDataDir(fixtureRepo('deploy-manifests')).then((r) => r.dataDir))

type FileRow = { disposition: string; disposition_detail: string | null; capabilities: string }

describe('Kubernetes manifests: templated, malformed and namespaced', () => {
  it('FR9830 a Helm template is indexed, partial, with the reason templated:helm, and no literal is taken from inside {{ }}', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const f = db.prepare("select disposition, disposition_detail, capabilities from file where path = 'helm/templates/deployment.yaml'").get() as FileRow
      expect([f.disposition, f.disposition_detail, JSON.parse(f.capabilities).symbols]).toEqual(['indexed', 'templated:helm', 'partial'])
      const text = JSON.stringify([db.prepare("select s.signature from symbol s join file f on f.id = s.file_id where f.path = 'helm/templates/deployment.yaml'").all(), db.prepare('select detail from assertion').all()])
      expect(text).not.toContain('.Values')
      expect(text).not.toContain('Release')
    })
  }, 240000)

  it('FR9831 a manifest that is not valid YAML is failed with invalid_yaml and the line, and gives no facts', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const f = db.prepare("select disposition, disposition_detail from file where path = 'k8s/broken.yaml'").get() as FileRow
      expect(f.disposition).toBe('failed')
      expect(f.disposition_detail).toMatch(/^invalid_yaml:line \d+: /)
      expect(db.prepare("select count(*) as n from symbol s join file f on f.id = s.file_id where f.path = 'k8s/broken.yaml' and s.kind <> 'module'").get()).toEqual({ n: 0 })
    })
  }, 240000)

  it('FR9832 a workload carries metadata.namespace in its signature and its image row, and an absent namespace is absent, not default', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const symbols = db.prepare("select s.qualified_name, s.signature from symbol s where s.kind = 'workload' and s.qualified_name like 'k8s/ledger.yaml:%' order by s.start_byte").all() as Array<{ qualified_name: string; signature: string }>
      expect(symbols.map((s) => [s.qualified_name, s.signature])).toEqual([
        ['k8s/ledger.yaml:Deployment/ledger', 'kind: Deployment; namespace: staging; image: registry.x.test/shop/ledger@sha256:1111111111111111111111111111111111111111111111111111111111111111'],
        ['k8s/ledger.yaml:Deployment/audit', 'kind: Deployment; image: registry.x.test/shop/audit:1'],
      ])
      const rows = (db.prepare("select s.name, a.detail from assertion a join symbol s on s.id = a.source_id where s.qualified_name like 'k8s/ledger.yaml:%' and a.type = 'references'").all() as Array<{ name: string; detail: string }>).map((r) => [r.name, JSON.parse(r.detail).namespace])
      expect(rows.sort()).toEqual([['audit', undefined], ['ledger', 'staging']])
    })
  }, 240000)

  it('FR9834 a malformed document keeps the valid documents beside it: their facts stay, the file is partial, and the document is named with its index and line', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const f = db.prepare("select disposition, disposition_detail, capabilities from file where path = 'k8s/mixed.yaml'").get() as FileRow
      expect([f.disposition, JSON.parse(f.capabilities).symbols]).toEqual(['indexed', 'partial'])
      expect(f.disposition_detail).toMatch(/^invalid_yaml:document 2: line \d+: /)
      const names = (db.prepare("select s.name from symbol s join file f on f.id = s.file_id where f.path = 'k8s/mixed.yaml' and s.kind = 'workload' order by s.start_byte").all() as Array<{ name: string }>).map((r) => r.name)
      expect(names).toEqual(['billing', 'reports'])
    })
  }, 240000)

  it('FR9835 a file whose every document is malformed still fails, as FR9831 says', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => expect((db.prepare("select disposition from file where path = 'k8s/broken.yaml'").get() as FileRow).disposition).toBe('failed'))
  }, 240000)

  it('FR9836 an anchor, a merge key and a tag are read, not reported as invalid YAML; both workloads of the file are read', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const f = db.prepare("select disposition, disposition_detail, capabilities from file where path = 'k8s/anchored.yaml'").get() as FileRow
      expect(f.disposition).toBe('indexed')
      expect(f.disposition_detail ?? '').not.toMatch(/invalid_yaml/)
      expect(JSON.parse(f.capabilities).symbols).toBe('complete')
      expect((db.prepare("select s.name from symbol s join file f on f.id = s.file_id where f.path = 'k8s/anchored.yaml' and s.kind = 'workload'").all() as Array<{ name: string }>).map((r) => r.name)).toEqual(['mailer', 'again'])
    })
  }, 240000)

  it('FR9837 the build adapter is at least 0.3.4 and the syntax adapter at least 0.8.3', () => {
    const dist = path.dirname(createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax'))
    const version = (file: string, files: unknown[] = []) => {
      const out = spawnSync(process.execPath, [path.join(dist, file)], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspace: dist, files } }) + '\n', encoding: 'utf8', timeout: 20000 })
      return (JSON.parse(out.stdout.split('\n')[0]!) as { result: { adapter: { version: string } } }).result.adapter.version.split('.').map(Number)
    }
    const atLeast = ([a, b, c]: number[], [x, y, z]: number[]) => a! * 1e6 + b! * 1e3 + c! >= x! * 1e6 + y! * 1e3 + z!
    expect(atLeast(version('build.mjs'), [0, 3, 4])).toBe(true)
    expect(atLeast(version(path.basename(createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax'))), [0, 8, 3])).toBe(true)
  })
})
