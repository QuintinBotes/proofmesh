import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { snapshotFile } from '../src/meshstore/snapshot.js'
import { RULES, routeScore } from '../src/links/index.js'
import { isDocsPath, isFixturePath } from '../src/query/tests.js'
import { cli, tmpDir } from './helpers.js'

type Repos = Record<string, Record<string, string>>
const serve = (route: string, verb = 'post') => `from fastapi import FastAPI\napp = FastAPI()\n\n@app.${verb}("${route}")\ndef handler(): return {}\n`
const client = (call: string) => `import httpx\n\nclass Client:\n    def __init__(self, base: str):\n        self._http = httpx.AsyncClient(base_url=base)\n\n    async def run(self):\n        return await self._http.${call}\n`
const ok = (...args: string[]) => { const r = cli(args); expect(r.status, r.stderr).toBe(0); return r.stdout }

/** Writes each repository's files, indexes it and returns the data directory. */
function index(repos: Repos) {
  const d = tmpDir(), dirs: Record<string, string> = {}
  ok('--data-dir', d, 'init')
  for (const [name, files] of Object.entries(repos)) {
    const dir = (dirs[name] = tmpDir(`pm-lp-${name}-`))
    for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text) }
    ok('--data-dir', d, 'repo', 'add', dir, '--name', name)
    ok('--data-dir', d, 'index', dir)
  }
  return { d, dirs }
}
const workspace = (d: string, dirs: Record<string, string>, name: string, ...members: string[]) => { ok('--data-dir', d, 'workspace', 'add', name, ...members.map((m) => dirs[m]!)); return ok('--data-dir', d, 'workspace', 'link', name) }

/** The http_route links of a workspace by the source's qualified name: how each resolved, to which targets, with its detail. */
function routes(d: string, name: string) {
  const c = Catalog.open(d)
  try {
    const record = c.latestLinkFile(name)!
    const db = new Database(path.join(d, 'links', `${record.id}.db`), { readonly: true })
    const members = db.prepare('select repository_id, snapshot_id, name from member').all() as Array<{ repository_id: string; snapshot_id: string; name: string }>
    const symbol = (repo: string | null, id: string | null) => {
      const m = members.find((x) => x.repository_id === repo)
      if (!m || !id) return null
      const s = new Database(snapshotFile(c, c.snapshot(m.snapshot_id)!), { readonly: true })
      try { return `${m.name}: ${(s.prepare('select qualified_name from symbol where id = ?').get(id) as { qualified_name: string }).qualified_name}` } finally { s.close() }
    }
    const rows = db.prepare("select id, source_repository_id, source_symbol_id, target_repository_id, target_symbol_id, confidence, resolution, reason, detail from link where rule = 'http_route'").all() as Array<Record<string, string | number | null>>
    const out = rows.map((r) => ({
      source: symbol(r.source_repository_id as string, r.source_symbol_id as string)!.replace(/^[^:]*: /, ''), resolution: r.resolution as string, reason: r.reason as string | null, confidence: r.confidence as number,
      targets: [...(r.target_symbol_id ? [symbol(r.target_repository_id as string, r.target_symbol_id as string)] : (db.prepare('select target_repository_id as r, target_symbol_id as s from link_candidate where link_id = ?').all(r.id) as Array<{ r: string; s: string }>).map((t) => symbol(t.r, t.s)))].sort(),
      detail: r.detail ? (JSON.parse(r.detail as string) as Record<string, unknown>) : null,
    }))
    db.close()
    return out.sort((x, y) => (x.source < y.source ? -1 : 1))
  } finally { c.close() }
}

describe('FR8100 FR8106 a link file is sealed per workspace', () => {
  it('FR8100 a second workspace with the same members and inputs seals its own link file, and the catalog finds it', () => {
    const { d, dirs } = index({ shopgw: { 'main.py': serve('/api/v1/orders/add') }, portalapp: { 'app/client.py': client('post("/api/v1/orders/add", json={})') } })
    expect(workspace(d, dirs, 'one', 'shopgw', 'portalapp')).toMatch(/sealed for workspace one/)
    expect(workspace(d, dirs, 'two', 'shopgw', 'portalapp')).toMatch(/sealed for workspace two/)
    const c = Catalog.open(d)
    try { expect(c.latestLinkFile('two')!.id).not.toBe(c.latestLinkFile('one')!.id) } finally { c.close() }
    expect(ok('--data-dir', d, 'workspace', 'link', 'two')).toMatch(/unchanged/)
    expect(routes(d, 'two').map((r) => [r.resolution, r.targets])).toEqual(routes(d, 'one').map((r) => [r.resolution, r.targets]))
  }, 300000)

  it('FR8106 the http_route rule is version 6, so a link file sealed under version 5 is sealed again', () => {
    expect(Number(RULES.http_route)).toBeGreaterThanOrEqual(6)
  })
})

describe('FR8101 a server segment with text outside its braces matches only a client segment that fits it', () => {
  it('FR8101 routeScore: {id}:cancel, {id}.json and v{version} never match a bare literal, and {id} and {id:guid} still do', () => {
    for (const [client, server, score] of [
      ['POST orders/add', 'POST api/v1/orders/{order_id}:cancel', 0],
      ['POST orders/add', 'POST api/v1/orders/{id:guid}:sendEmail', 0],
      ['GET files/report', 'GET files/{name}.json', 0],
      ['GET files/report.json', 'GET files/{name}.json', 0.9],
      ['GET api/v2/items', 'GET api/v{version}/items', 0.9],
      ['GET api/x/items', 'GET api/v{version}/items', 0],
      ['POST orders/{order}:cancel', 'POST orders/{order_id}:cancel', 0.9],
      ['POST orders/cancel', 'POST orders/{order_id}', 0.9],
      ['POST orders/cancel', 'POST orders/{id:guid}', 0.9],
      ['POST orders/42', 'POST orders/{id}', 0.9],
    ] as const) expect([client, server, routeScore(client, server)]).toEqual([client, server, score])
  })

  it('FR8101 the call to orders/add has no target when the only route is {order_id}:cancel, and links the route that is orders/add when another repository has it', () => {
    const { d, dirs } = index({
      shopgw: { 'main.py': serve('/api/v1/orders/{order_id}:cancel') },
      connector: { 'main.py': serve('/api/connector/v1/orders/add') },
      portalapp: { 'app/client.py': client('post("/orders/add", json={})') },
    })
    workspace(d, dirs, 'ws', 'shopgw', 'portalapp')
    expect(routes(d, 'ws')).toMatchObject([{ source: 'app/client:Client.run', resolution: 'unresolved', reason: 'no_match', targets: [] }])
    workspace(d, dirs, 'ws3', 'shopgw', 'connector', 'portalapp')
    expect(routes(d, 'ws3')).toMatchObject([{ resolution: 'resolved', targets: ['connector: POST api/connector/v1/orders/add'] }])
  }, 300000)
})

describe('FR8102 a path served in full by one member and as the end of a longer route by another is a candidate', () => {
  const repos = (): Repos => ({
    shopgw: { 'main.py': serve('/quotes/getAll', 'get') },
    billapi: { 'main.py': serve('/api/partner/v2/quotes/getAll') },
    portalapp: { 'app/client.py': 'import httpx\n\nclass BillClient:\n    def __init__(self, base: str):\n        self._base = base\n        self._http = httpx.AsyncClient()\n\n    async def _get(self, path: str):\n        return await self._http.get(f"{self._base}/api/partner/v2{path}")\n\n    async def quotes(self):\n        return await self._get("/quotes/getAll")\n' },
  })
  it('FR8102 names both members as candidates; with only the root route it still resolves', () => {
    const { d, dirs } = index(repos())
    workspace(d, dirs, 'both', 'shopgw', 'billapi', 'portalapp')
    expect(routes(d, 'both').filter((r) => r.source === 'app/client:BillClient.quotes')).toMatchObject([{ resolution: 'candidate', reason: 'ambiguous', targets: ['billapi: POST api/partner/v2/quotes/getAll', 'shopgw: GET quotes/getAll'] }])
    workspace(d, dirs, 'one', 'shopgw', 'portalapp')
    expect(routes(d, 'one').filter((r) => r.source === 'app/client:BillClient.quotes')).toMatchObject([{ resolution: 'resolved', confidence: 1, targets: ['shopgw: GET quotes/getAll'] }])
  }, 300000)
})

describe('FR8103 a client path whose base URL is unknown is a candidate when it has fewer than three literal segments', () => {
  it('FR8103 GET projects with prefix_unknown is a candidate carrying prefix_unknown; GET api/v2/projects/list keeps its score', () => {
    const { d, dirs } = index({
      shopgw: { 'main.py': `${serve('/projects', 'get')}\n@app.get("/api/v2/projects/list")\ndef listing(): return []\n` },
      portalweb: { 'src/web.ts': "declare const base: string\n\nexport const short = () => fetch(base + '/projects')\nexport const long = () => fetch(base + '/api/v2/projects/list')\n", 'tsconfig.json': '{"compilerOptions":{"target":"ES2022","module":"ESNext","strict":true,"noEmit":true},"include":["src/**/*.ts"]}' },
    })
    workspace(d, dirs, 'ws', 'shopgw', 'portalweb')
    expect(routes(d, 'ws')).toMatchObject([
      { source: 'src/web:long', resolution: 'resolved', confidence: 1, targets: ['shopgw: GET api/v2/projects/list'], detail: { prefix_unknown: true } },
      { source: 'src/web:short', resolution: 'candidate', reason: 'ambiguous', targets: ['shopgw: GET projects'], detail: { prefix_unknown: true } },
    ])
  }, 300000)
})

describe('FR8104 FR8105 calls from tests and documentation are marked, and routes declared by fixtures are no target', () => {
  it('FR8104 FR8105 the production call resolves; the docs and test calls are candidates with source_role; the fixture route is no target', () => {
    const swagger = '{"openapi":"3.0.0","info":{"title":"Pets","version":"1"},"paths":{"/api/v1/pets/{id}":{"get":{"operationId":"getPet","responses":{"200":{"description":"ok"}}}}}}'
    const call = 'import httpx\n\n\ndef add():\n    return httpx.post("https://billapi.test/api/partner/v2/orders/add")\n'
    const { d, dirs } = index({
      billapi: { 'main.py': serve('/api/partner/v2/orders/add'), 'packages/contracts/__fixtures__/pets.swagger.json': swagger },
      portalapp: {
        'app/client.py': `${call}\n\nasync def pet(http):\n    return await http.get("/api/v1/pets/42")\n`,
        'docs/poc/sketch.py': call,
        'tests/test_orders.py': 'def test_add(client):\n    client.post("/api/partner/v2/orders/add")\n',
      },
    })
    workspace(d, dirs, 'ws', 'billapi', 'portalapp')
    expect(routes(d, 'ws').map(({ source, resolution, reason, confidence, targets, detail }) => ({ source, resolution, reason, confidence, targets, detail }))).toEqual([
      { source: 'app/client:add', resolution: 'resolved', reason: null, confidence: 1, targets: ['billapi: POST api/partner/v2/orders/add'], detail: null },
      { source: 'app/client:pet', resolution: 'unresolved', reason: 'no_match', confidence: 1, targets: [], detail: null },
      { source: 'docs/poc/sketch:add', resolution: 'candidate', reason: 'ambiguous', confidence: 1, targets: ['billapi: POST api/partner/v2/orders/add'], detail: { source_role: 'docs' } },
      { source: 'tests/test_orders:test_add', resolution: 'candidate', reason: 'ambiguous', confidence: 1, targets: ['billapi: POST api/partner/v2/orders/add'], detail: { source_role: 'test' } },
    ])
  }, 300000)

  it('FR8105 isFixturePath and isDocsPath name the directories, at any depth', () => {
    for (const p of ['__fixtures__/a.json', 'pkg/__fixtures__/a.json', 'fixtures/a.json', 'src/testdata/a.json', 'test_data/a.json', 'pkg/__mocks__/a.ts', 'mocks/a.ts', 'examples/a.py']) expect([p, isFixturePath(p)]).toEqual([p, true])
    for (const p of ['src/fixturesque/a.py', 'src/app/a.py', 'src/mockery/a.py', 'myexamples/a.py']) expect([p, isFixturePath(p)]).toEqual([p, false])
    for (const p of ['docs/a.py', 'doc/a.py', 'a/documentation/a.py', 'docs/poc/a.py', 'poc/a.py', 'examples/a.py', 'samples/a.py', 'demo/a.py']) expect([p, isDocsPath(p)]).toEqual([p, true])
    for (const p of ['app/client.py', 'src/docstrings/a.py', 'app/docs.py']) expect([p, isDocsPath(p)]).toEqual([p, false])
  })
})

describe('FR8570 FR8573 #795 a Python client path keeps the module constant it starts with', () => {
  const hono = { 'src/routes.ts': "import { Hono } from 'hono';\nexport const routes = new Hono();\nroutes.get('/reports', (c) => c.json([]));\n", 'package.json': '{"name":"wsb","dependencies":{"hono":"4.0.0"}}' }
  const billing = (call: string) => `import httpx\n\nBASE_PATH = "api/billing"\n\nclass BillingClient:\n    def __init__(self, client: httpx.AsyncClient, base: str) -> None:\n        self._client = client\n        self._base = base\n\n    async def list_reports(self) -> list[dict]:\n        resp = await self._client.get(${call})\n        return resp.json()\n`
  const shown = (d: string) => routes(d, 'syn').map(({ source, resolution, targets }) => ({ source, resolution, targets }))

  it('FR8570 FR8572 f"{BASE_PATH}/reports" is GET api/billing/reports, so a server that serves only reports is no match', () => {
    const { d, dirs } = index({ wsa: { 'app/client.py': billing('f"{BASE_PATH}/reports"') }, wsb: hono })
    workspace(d, dirs, 'syn', 'wsa', 'wsb')
    expect(shown(d)).toEqual([{ source: 'app/client:BillingClient.list_reports', resolution: 'unresolved', targets: [] }])
  }, 300000)

  it('FR8571 a base URL variable that is no module constant is still the host, not a segment', () => {
    const { d, dirs } = index({ wsa: { 'app/client.py': billing('f"{self._base}/reports"') }, wsb: hono })
    workspace(d, dirs, 'syn', 'wsa', 'wsb')
    expect(shown(d)).toEqual([{ source: 'app/client:BillingClient.list_reports', resolution: 'resolved', targets: ['wsb: GET reports'] }])
  }, 300000)

  it('FR8572 a server that serves the whole prefixed path is still linked at confidence 1', () => {
    const { d, dirs } = index({ wsa: { 'app/client.py': billing('f"{BASE_PATH}/reports"') }, wsb: { 'main.py': serve('/api/billing/reports', 'get') } })
    workspace(d, dirs, 'syn', 'wsa', 'wsb')
    expect(routes(d, 'syn').map(({ resolution, confidence, targets }) => ({ resolution, confidence, targets }))).toEqual([{ resolution: 'resolved', confidence: 1, targets: ['wsb: GET api/billing/reports'] }])
  }, 300000)
})
