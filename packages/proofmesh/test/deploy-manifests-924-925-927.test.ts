import { describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, withSnapshot } from './helpers.js'

// fixtures/deploy-manifests (see its PROVENANCE.md). FR9780 to FR9782 are traced to this file in policy/traceability.json, and FR9783 is the traceability entry and changelog line.
let indexed: Promise<string> | undefined
const fixture = () => (indexed ??= indexedDataDir(fixtureRepo('deploy-manifests')).then((r) => r.dataDir))

type FileRow = { disposition: string; disposition_detail: string | null; capabilities: string }

describe('Kubernetes manifests: templated, malformed and namespaced', () => {
  it('FR9780 a Helm template is indexed, partial, with the reason templated:helm, and no literal is taken from inside {{ }}', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const f = db.prepare("select disposition, disposition_detail, capabilities from file where path = 'helm/templates/deployment.yaml'").get() as FileRow
      expect([f.disposition, f.disposition_detail, JSON.parse(f.capabilities).symbols]).toEqual(['indexed', 'templated:helm', 'partial'])
      const text = JSON.stringify([db.prepare("select s.signature from symbol s join file f on f.id = s.file_id where f.path = 'helm/templates/deployment.yaml'").all(), db.prepare('select detail from assertion').all()])
      expect(text).not.toContain('.Values')
      expect(text).not.toContain('Release')
    })
  }, 240000)

  it('FR9781 a manifest that is not valid YAML is failed with invalid_yaml and the line, and gives no facts', async () => {
    const d = await fixture()
    withSnapshot(d, (db) => {
      const f = db.prepare("select disposition, disposition_detail from file where path = 'k8s/broken.yaml'").get() as FileRow
      expect(f.disposition).toBe('failed')
      expect(f.disposition_detail).toMatch(/^invalid_yaml:line \d+: /)
      expect(db.prepare("select count(*) as n from symbol s join file f on f.id = s.file_id where f.path = 'k8s/broken.yaml' and s.kind <> 'module'").get()).toEqual({ n: 0 })
    })
  }, 240000)

  it('FR9782 a workload carries metadata.namespace in its signature and its image row, and an absent namespace is absent, not default', async () => {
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
})
