import { describe, expect, it } from 'vitest'
import { indexedRepo, rows, withSnapshot } from './helpers.js'

// #926 and #903: expectations are hand-written from the two synthetic repositories below. FR9800 to FR9806 are the spec entries.
const OPENAPI = `openapi: 3.0.3
info:
  title: Ledger.v1
  version: "1"
paths:
  /v1/entries:
    post:
      operationId: addEntry
      requestBody:
        content:
          application/json:
            schema:
              $ref: "https://schemas.x.test/common.yaml#/components/schemas/Entry"
      responses:
        "201":
          description: created
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Local"
  /v1/entries/{id}:
    get:
      operationId: getEntry
      responses:
        "200":
          $ref: "./shared.yaml#/components/responses/Entry"
components:
  schemas:
    Local:
      type: object
`
const CATALOG = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata: {name: settlement, annotations: {backstage.io/source-location: "url:https://git.x.test/acme/settlement/tree/main/"}}
spec: {type: service, lifecycle: production, owner: "group:default/team-settlement", providesApis: [settlement-v1, ghost-api], consumesApis: [api:other/ledger-v1], dependsOn: ["resource:default/db"]}
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata: {name: settlement-v1, title: Settlement.v1}
spec: {type: openapi, lifecycle: production, owner: team-settlement, definition: {$text: ./openapi.yaml}}
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata: {name: Team-Settlement}
spec: {type: team, children: []}
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata: {name: db, namespace: default}
spec: {type: database, owner: team-settlement}
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata: {name: remote-v1}
spec: {type: openapi, owner: team-settlement, definition: {$text: "https://specs.x.test/remote.yaml"}}
---
apiVersion: backstage.io/v1alpha1
kind: User
metadata: {name: someone}
spec: {}
`
const DATA_REFS = `openapi: 3.0.3
info: {title: T, version: "1"}
paths:
  /a:
    get:
      responses:
        "200":
          description: ok
          content:
            application/json:
              example: {"$ref": "./not-a-ref.json"}
              examples:
                inline:
                  value: {"$ref": "./also-data.json"}
                shared:
                  $ref: "./examples.yaml#/shared"
              schema:
                type: object
                properties:
                  example:
                    $ref: "./props.yaml#/Example"
                  note: {type: string, example: "see https://x.test"}
`
const DUPLICATE = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata: {name: web}
spec: {type: service, owner: team-a, dependsOn: ["resource:default/db"]}
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata: {name: db}
spec: {type: database}
`
const REPO = { 'settlement/catalog-info.yaml': CATALOG, 'settlement/openapi.yaml': OPENAPI }

describe('FR9800 FR9801 an OpenAPI $ref to another document is recorded as unresolved and never followed', () => {
  it('FR9800 FR9801 the remote and relative-file refs are rows at their lines from their operations; the same-document ref is not', async () => {
    const { dataDir } = await indexedRepo({ 'api/openapi.yaml': OPENAPI })
    withSnapshot(dataDir, (db) => {
      const refs = rows(db, 'references').filter((r) => r.detail?.rule === 'openapi_external_ref')
      expect(refs.map((r) => [r.from, r.resolution, r.reason, r.detail!.ref, r.line, r.path])).toEqual([
        ['GET v1/entries/{id}', 'unresolved', 'outside_capability', './shared.yaml#/components/responses/Entry', 26, 'api/openapi.yaml'],
        ['POST v1/entries', 'unresolved', 'outside_capability', 'https://schemas.x.test/common.yaml#/components/schemas/Entry', 13, 'api/openapi.yaml'],
      ])
      const caps = JSON.parse(db.prepare("select capabilities from file where path = 'api/openapi.yaml'").pluck().get() as string)
      expect(caps.symbols).toBe('partial')
    })
  }, 240000)
})

describe('FR9802 FR9803 FR9804 FR9805 a Backstage catalog file yields entities, owners and relations', () => {
  it('FR9802 each entity of a multi-document stream is a symbol of its kind, with its location', async () => {
    const { dataDir } = await indexedRepo(REPO)
    withSnapshot(dataDir, (db) => {
      const symbols = db.prepare("select kind, qualified_name, signature, start_line from symbol where kind in ('service', 'team', 'resource') order by start_line").all() as Array<{ kind: string; qualified_name: string; signature: string; start_line: number }>
      expect(symbols.map((s) => [s.kind, s.qualified_name, s.signature, s.start_line])).toEqual([
        ['service', 'component:default/settlement', 'kind: Component; type: service; lifecycle: production; location: url:https://git.x.test/acme/settlement/tree/main/', 1],
        ['service', 'api:default/settlement-v1', 'kind: API; type: openapi; lifecycle: production; location: settlement; title: Settlement.v1', 6],
        ['team', 'group:default/team-settlement', 'kind: Group; type: team', 11],
        ['resource', 'resource:default/db', 'kind: Resource; type: database', 16],
        ['service', 'api:default/remote-v1', 'kind: API; type: openapi; location: settlement', 21],
      ])
    })
  }, 240000)

  it('FR9803 FR9805 owner and relations resolve by entity ref, case-folded and namespaced; an undeclared one is a named backstage external', async () => {
    const { dataDir } = await indexedRepo(REPO)
    withSnapshot(dataDir, (db) => {
      const edges = rows(db, 'owned_by', 'references', 'depends_on').filter((r) => r.detail?.rule === 'backstage_relation')
      expect(edges.map((r) => [r.type, r.from, r.to, r.resolution, r.origin, r.detail!.relation, r.line].join('|')).sort()).toEqual([
        ['depends_on', 'component:default/settlement', 'backstage:api:other/ledger-v1', 'resolved_external', 'configuration_adapter', 'consumesApis', 4],
        ['depends_on', 'component:default/settlement', 'resource:default/db', 'resolved', 'configuration_adapter', 'dependsOn', 4],
        ['owned_by', 'api:default/remote-v1', 'group:default/team-settlement', 'resolved', 'configuration_adapter', 'owner', 24],
        ['owned_by', 'api:default/settlement-v1', 'group:default/team-settlement', 'resolved', 'configuration_adapter', 'owner', 9],
        ['owned_by', 'component:default/settlement', 'group:default/team-settlement', 'resolved', 'configuration_adapter', 'owner', 4],
        ['owned_by', 'resource:default/db', 'group:default/team-settlement', 'resolved', 'configuration_adapter', 'owner', 19],
        ['references', 'component:default/settlement', 'api:default/settlement-v1', 'resolved', 'configuration_adapter', 'providesApis', 4],
        ['references', 'component:default/settlement', 'backstage:api:default/ghost-api', 'resolved_external', 'configuration_adapter', 'providesApis', 4],
      ].map((r) => r.join('|')).sort())
    })
  }, 240000)

  it('FR9804 a local definition links the API to its file, a remote one is recorded unresolved and never fetched', async () => {
    const { dataDir } = await indexedRepo(REPO)
    withSnapshot(dataDir, (db) => {
      const defs = db.prepare("select s.qualified_name as src, a.resolution, a.reason, a.target_kind, f.path as target from assertion a join symbol s on s.id = a.source_id left join file f on f.id = a.target_id and a.target_kind = 'file' where json_extract(a.detail, '$.rule') = 'backstage_definition' order by s.qualified_name").all() as Array<Record<string, unknown>>
      expect(defs).toEqual([
        { src: 'api:default/remote-v1', resolution: 'unresolved', reason: 'outside_capability', target_kind: null, target: null },
        { src: 'api:default/settlement-v1', resolution: 'resolved', reason: null, target_kind: 'file', target: 'settlement/openapi.yaml' },
      ])
      const caps = JSON.parse(db.prepare("select capabilities from file where path = 'settlement/catalog-info.yaml'").pluck().get() as string)
      expect(caps.symbols).toBe('partial')
    })
  }, 240000)

  it('FR9800 a $ref inside an example, an examples array or an Example Object value is data, a property named example and an examples member Reference are not', async () => {
    const { dataDir } = await indexedRepo({ 'api/openapi.yaml': DATA_REFS })
    withSnapshot(dataDir, (db) => {
      const refs = rows(db, 'references').filter((r) => r.detail?.rule === 'openapi_external_ref')
      expect(refs.map((r) => [r.detail!.ref, r.line])).toEqual([['./examples.yaml#/shared', 16], ['./props.yaml#/Example', 21]])
    })
  }, 240000)

  it('FR9803 a ref that two catalog files declare is ambiguous between both, never the one read last', async () => {
    const { dataDir } = await indexedRepo({ 'a/catalog-info.yaml': DUPLICATE, 'b/catalog-info.yaml': DUPLICATE.replace('name: web', 'name: other') })
    withSnapshot(dataDir, (db) => {
      const dep = db.prepare("select a.id, a.resolution, a.reason from assertion a join symbol s on s.id = a.source_id where a.type = 'depends_on' and s.qualified_name = 'component:default/web'").get() as { id: string; resolution: string; reason: string }
      expect([dep.resolution, dep.reason]).toEqual(['ambiguous', 'ambiguous'])
      const candidates = db.prepare('select f.path from assertion_candidate c join symbol s on s.id = c.symbol_id join file f on f.id = s.file_id where c.assertion_id = ? order by f.path').pluck().all(dep.id)
      expect(candidates).toEqual(['a/catalog-info.yaml', 'b/catalog-info.yaml'])
    })
  }, 240000)
})
