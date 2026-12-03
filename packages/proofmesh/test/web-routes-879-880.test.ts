// #879 Rails routes and #880 Laravel routes are endpoints (FR9470 to FR9488; FR9488 is the traceability of the rest): the expected facts are written by hand in fixtures/rails-routes and fixtures/laravel-routes
// (expected.json), from the routing guides; nothing here is copied from the adapter's output.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { expectedFor, fixtureRepo, indexedDataDir, symbolId, tmpDir, tool, withSnapshot } from './helpers.js'

type Expected = { file?: string; line: number; source: string; target: string | null; resolution?: string; reason?: string; why?: string }
type Row = { file: string; line: number; source: string; target: string | null; resolution: string; reason: string | null; why: string | null; inferred: boolean }

/** Every `exposes` of the snapshot, with the site it was read at. */
const exposes = (dataDir: string): Row[] => withSnapshot(dataDir, (db) => (db.prepare(`select a.resolution, a.reason, a.detail, s.qualified_name src, t.qualified_name dst, e.start_line line, f.path from assertion a
  join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
  where a.type = 'exposes' and a.adapter = 'syntax'`).all() as Array<{ resolution: string; reason: string | null; detail: string; src: string; dst: string | null; line: number; path: string }>).map((r) => {
  const detail = JSON.parse(r.detail) as { why?: string; inferred?: string }
  return { file: r.path, line: r.line, source: r.src, target: r.dst, resolution: r.resolution, reason: r.reason, why: detail.why ?? null, inferred: detail.inferred !== undefined }
}))
const key = (a: { file: string; line: number; source: string; target: string | null }) => `${a.file}|${String(a.line).padStart(5, '0')}|${a.source}|${a.target}`
const order = (a: Parameters<typeof key>[0], b: typeof a) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)
const expectedRows = (e: { rule: string; exposes: Expected[] }, file?: string): Array<Omit<Row, 'inferred'>> => e.exposes.map((x) => ({ file: x.file ?? file!, line: x.line, source: x.source, target: x.target, resolution: x.resolution ?? 'resolved', reason: x.reason ?? null, why: x.why ?? null })).sort(order)
const withoutBasis = (rows: Row[]) => rows.map(({ inferred: _, ...r }) => r).sort(order)

/** A copy of a fixture with a TypeScript client added. */
const withClient = (fixture: string, client: string) => {
  const repo = tmpDir('pm-routes-'), source = fixtureRepo(fixture)
  fs.cpSync(source, repo, { recursive: true })
  fs.mkdirSync(path.join(repo, 'web'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true }, include: ['web/*.ts'] }))
  fs.writeFileSync(path.join(repo, 'web', 'client.ts'), client)
  return repo
}
/** What each client function was linked to by the http_route rule: `resolution caller -> handler (endpoint)`. */
const links = (dataDir: string) => withSnapshot(dataDir, (db) => (db.prepare(`select a.resolution, s.qualified_name src, t.qualified_name dst, a.detail from assertion a join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id
  where a.adapter = 'seams-http' and a.type = 'dispatches_to' order by src`).all() as Array<{ resolution: string; src: string; dst: string | null; detail: string }>).map((r) => `${r.resolution} ${r.src} -> ${r.dst} (${JSON.parse(r.detail).endpoint})`))
/** The endpoints the expectation names as a source (a route the rules cannot read has the routes file's module as its source), sorted. */
const declared = (e: { exposes: Expected[] }) => [...new Set(e.exposes.map((x) => x.source).filter((s) => / /.test(s)))].sort()
/** The endpoints that expose a symbol. */
const inbound = (dataDir: string, symbol: string) => (tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, symbol), direction: 'in', types: ['exposes'] }).data.relationships as Array<{ other: { qualified_name?: string; name?: string } }>).map((r) => r.other.qualified_name ?? r.other.name!).sort()
const entries = (dataDir: string) => (tool(dataDir, 'find_entry_points', { limits: { max_rows: 200 } }).data.entries as Array<{ reason: string; name: string; path: string }>)

describe('FR9470 to FR9477 Rails routes in config/routes.rb are endpoints (#879)', () => {
  const E = expectedFor('rails-routes')
  it('FR9470 resources expand to their actions, cut by only and except, and nest under /{resource}_id; FR9471 member, collection, a singular resource and root are read', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('rails-routes'))
    const got = withoutBasis(exposes(dataDir)).filter((r) => r.line <= 10)
    expect(got).toEqual(expectedRows(E, 'config/routes.rb').filter((r) => r.line <= 10))
    // GET /orders and GET /orders/{id} expose OrdersController#index and #show, and `resources :items` has no destroy, new or edit.
    expect(got.filter((r) => r.line === 3).map((r) => [r.source, r.target!.split(':')[1]]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1))).toEqual([['GET orders', 'OrdersController.index'], ['GET orders/{id}', 'OrdersController.show']])
    expect(got.filter((r) => r.line === 8).map((r) => r.source.split(' ')[0]).sort()).toEqual(['GET', 'GET', 'PATCH', 'POST', 'PUT'])
  }, 240000)

  it('FR9472 namespace and scope prefixes and modules, the hash-rocket form and match via are read; FR9473 a module-wrapped and a compact controller are both found, and a row is inferred', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('rails-routes'))
    const rows = exposes(dataDir)
    expect(withoutBasis(rows).filter((r) => r.line > 10 && r.line <= 18)).toEqual(expectedRows(E, 'config/routes.rb').filter((r) => r.line > 10 && r.line <= 18))
    // Every resolved row says it rests on the controller naming convention, so the answers label it inferred.
    expect(rows.filter((r) => r.resolution === 'resolved').every((r) => r.inferred)).toBe(true)
    expect(withSnapshot(dataDir, (db) => db.prepare("select count(*) as n from assertion where type = 'exposes' and adapter = 'syntax' and json_extract(detail, '$.rule') != 'rails_route'").get())).toEqual({ n: 0 })
  }, 240000)

  it('FR9474 a route the rules cannot read stays unresolved with its reason, and a controller no file declares leaves its endpoint unresolved', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('rails-routes'))
    expect(withoutBasis(exposes(dataDir)).filter((r) => r.resolution === 'unresolved')).toEqual(expectedRows(E, 'config/routes.rb').filter((r) => r.resolution === 'unresolved'))
    // The ghost endpoint is declared; the unreadable routes name no endpoint.
    expect(withSnapshot(dataDir, (db) => (db.prepare("select qualified_name as q from symbol where kind = 'endpoint' and qualified_name like '%ghosts'").all()))).toEqual([{ q: 'GET ghosts' }])
  }, 240000)

  it('FR9475 find_entry_points lists every endpoint the routes declare, and OrdersController#show has the inbound exposes of its endpoint', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('rails-routes'))
    expect(entries(dataDir).filter((e) => e.reason === 'endpoint').map((e) => e.name).sort()).toEqual(declared(E))
    expect(inbound(dataDir, 'app/controllers/orders_controller:OrdersController.show')).toEqual(['GET orders/{id}'])
    expect(inbound(dataDir, 'app/controllers/orders_controller:OrdersController.archive')).toEqual([])
  }, 240000)

  it('FR9476 a client calling GET /orders/1 links to OrdersController#show through the http_route rule', async () => {
    const { dataDir } = await indexedDataDir(withClient('rails-routes', "export async function loadOrder(id: number) { return fetch(`/orders/${id}`) }\nexport async function sendOrder(id: number) { return fetch(`/orders/${id}/ship`, { method: 'POST' }) }\n"))
    expect(links(dataDir)).toEqual([
      'resolved web/client:loadOrder -> app/controllers/orders_controller:OrdersController.show (GET orders/{id})',
      'resolved web/client:sendOrder -> app/controllers/orders_controller:OrdersController.ship (POST orders/{id}/ship)',
    ])
  }, 240000)

  it('FR9477 a repository with no config/routes.rb gains no endpoint, and the other adapters are left alone', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('prisma-schema'))
    expect(exposes(dataDir)).toEqual([])
  }, 240000)
})

describe('FR9480 to FR9488 Laravel routes in routes/web.php and routes/api.php are endpoints (#880)', () => {
  const E = expectedFor('laravel-routes')
  it('FR9480 Route::get with [Controller::class, method], Controller@method and an invokable class expose the method, and routes/api.php gets the api prefix; FR9481 prefix, group and controller groups join their path', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('laravel-routes'))
    const rows = withoutBasis(exposes(dataDir)), want = expectedRows(E)
    const pick = (r: { line: number; file: string }, lines: number[]) => lines.includes(r.line) && r.file === 'routes/api.php'
    expect(rows.filter((r) => pick(r, [8, 10, 18, 19, 21, 22, 24]))).toEqual(want.filter((r) => pick(r, [8, 10, 18, 19, 21, 22, 24])))
    expect(rows.filter((r) => r.file === 'routes/web.php' && r.line === 7)).toEqual(want.filter((r) => r.file === 'routes/web.php' && r.line === 7))
  }, 240000)

  it('FR9482 apiResource expands to its five actions, a nested resource sits under its parent parameter, and resource honours only', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('laravel-routes'))
    const rows = withoutBasis(exposes(dataDir)), want = expectedRows(E)
    const pick = (r: { line: number; file: string }) => (r.file === 'routes/api.php' && (r.line === 15 || r.line === 16)) || (r.file === 'routes/web.php' && r.line === 8)
    expect(rows.filter(pick)).toEqual(want.filter(pick))
    expect(rows.filter((r) => r.file === 'routes/api.php' && r.line === 15)).toHaveLength(6)
  }, 240000)

  it('FR9483 a closure or an arrow function handler becomes a function symbol named after its registration', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('laravel-routes'))
    expect(withSnapshot(dataDir, (db) => db.prepare("select s.name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind = 'function' and s.name like 'Route::%' order by f.path, s.start_line").all())).toEqual([
      { name: "Route::get('/ping')", path: 'routes/api.php', line: 11 },
      { name: "Route::get('/')", path: 'routes/web.php', line: 6 },
    ])
  }, 240000)

  it('FR9484 two controllers of one short name are told apart by their use and namespace, and a route the rules cannot read stays unresolved with its reason', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('laravel-routes'))
    const rows = withoutBasis(exposes(dataDir)), want = expectedRows(E)
    expect(rows.filter((r) => r.line === 24 || r.resolution === 'unresolved')).toEqual(want.filter((r) => r.line === 24 || r.resolution === 'unresolved'))
    expect(rows).toEqual(want)
  }, 240000)

  it('FR9485 find_entry_points lists every endpoint the routes declare, and OrderController::show has the inbound exposes of its endpoints and ::archive none', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('laravel-routes'))
    expect(entries(dataDir).filter((e) => e.reason === 'endpoint').map((e) => e.name).sort()).toEqual(declared(E))
    expect(inbound(dataDir, 'App.Http.Controllers.OrderController.show')).toEqual(['GET api/legacy/{id}', 'GET api/orders/{id}', 'GET orders/{order}'])
    expect(inbound(dataDir, 'App.Http.Controllers.OrderController.archive')).toEqual([])
  }, 240000)

  it('FR9486 a client calling GET /api/orders/1 links to OrderController::show through the http_route rule', async () => {
    const { dataDir } = await indexedDataDir(withClient('laravel-routes', "export async function loadOrder(id: number) { return fetch(`/api/orders/${id}`) }\nexport async function listInvoices() { return fetch('/api/invoices') }\n"))
    expect(links(dataDir)).toEqual([
      'resolved web/client:listInvoices -> App.Http.Controllers.InvoiceController.index (GET api/invoices)',
      'resolved web/client:loadOrder -> App.Http.Controllers.OrderController.show (GET api/orders/{id})',
    ])
  }, 240000)

  it('FR9487 every Laravel row names rule laravel_route, and a repository with no routes directory gains none', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('laravel-routes'))
    expect(withSnapshot(dataDir, (db) => db.prepare("select count(*) as n from assertion where type = 'exposes' and adapter = 'syntax' and json_extract(detail, '$.rule') != 'laravel_route'").get())).toEqual({ n: 0 })
    expect(exposes((await indexedDataDir(fixtureRepo('prisma-schema'))).dataDir)).toEqual([])
  }, 240000)
})
