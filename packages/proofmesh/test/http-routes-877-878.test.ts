import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { snapshotFile } from '../src/meshstore/snapshot.js'
import { cli, indexedRepo, ROOT, rows, tmpDir, tool, withSnapshot } from './helpers.js'

// #877 and #878, from the synthetic repros of the issues. FR9430 to FR9436 are Spring's mappings (Java and Kotlin), FR9450 to FR9456 Go's registrations
// (net/http, gin, chi, echo), FR9460 to FR9462 what they give: links from a client in another repository, entry points, and code that is not unused.
// FR9437, FR9457 and FR9463 are the trace of each group.
const JAVA = `package shop;
import org.springframework.web.bind.annotation.*;
import java.util.List;

@RestController @RequestMapping("/orders")
class OrderController {
  static final String BASE = "/base";
  @GetMapping("/{id:\\\\d+}") Order get(@PathVariable long id) { return null; }
  @RequestMapping(value = "/search", method = RequestMethod.POST) List<Order> search() { return null; }
  @PutMapping(BASE + "/x") void put() { }
  @DeleteMapping("/{id}") void delete(@PathVariable long id) { }
  @PatchMapping({"/a", "/b"}) void patch() { }
  @RequestMapping("/any") void any() { }
  @GetMapping List<Order> all() { return null; }
  @RequestMapping(path = "/two", method = {RequestMethod.GET, RequestMethod.HEAD}) void two() { }
  @GetMapping(Paths.OTHER) void other() { }
  @GetMapping("/files/{*rest}") void files() { }
  @GetMapping("/wild/**") void wild() { }
  void helper() { }
}
class Plain { @GetMapping("/plain") void plain() { } }
@FeignClient interface Remote { @GetMapping("/remote") Order remote(); }
`
const NOT_SPRING = 'package other;\n@RestController @RequestMapping("/x")\nclass Looks { @GetMapping("/y") void y() { } }\n'
const KT = `package shop
import org.springframework.web.bind.annotation.*

const val ROOT = "/kt"

@RestController
@RequestMapping(ROOT + "/orders")
class OrderController(val svc: Svc) {
    companion object { const val INNER = "/in" }
    @GetMapping("/{id:\\\\d+}")
    fun get(@PathVariable id: Long): Order = svc.get(id)

    @RequestMapping(value = ["/search"], method = [RequestMethod.POST])
    fun search(): List<Order> = listOf()

    @PostMapping(path = [INNER + "/c", "/d"])
    fun c() {}

    @DeleteMapping
    fun d() {}

    @RequestMapping(value = arrayOf("/e"), method = arrayOf(RequestMethod.GET))
    fun e() {}

    @GetMapping("/p/$ver")
    fun interpolated() {}
}
`
const GO_MAIN = `package main

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/go-chi/chi/v5"
	"github.com/labstack/echo/v4"
)

const apiPrefix = "/api"

func netHTTP(mux *http.ServeMux, dynamic string) {
	mux.HandleFunc("GET /goods/{id}", getOrder)
	mux.HandleFunc("/x", plain)
	mux.HandleFunc("POST /inline/{name...}", func(w http.ResponseWriter, r *http.Request) { helper() })
	mux.Handle("example.com/h", http.HandlerFunc(plain))
	mux.HandleFunc(dynamic, getOrder)
}

func ginRoutes() {
	r := gin.Default()
	v1 := r.Group("/v1")
	v1.POST("/orders", createOrder)
	admin := v1.Group(apiPrefix + "/admin")
	admin.GET("/users/:id", getUser)
	r.GET("/files/*path", getOrder)
	r.Any("/any", plain)
	r.Handle("DELETE", "/handled", plain)
}

func chiRoutes(h *Handler) {
	c := chi.NewRouter()
	c.Get("/users/{id}", getUser)
	c.Route("/api", func(r chi.Router) {
		r.Get("/items/{id:[0-9]+}", h.Item)
		r.Route("/nested", func(r chi.Router) {
			r.Delete("/{x}", plain)
		})
		r.Group(func(r chi.Router) {
			r.With(mw).Post("/grouped", plain)
		})
	})
	c.Method("PATCH", "/m", plain)
}

func echoRoutes() {
	e := echo.New()
	e.DELETE("/users/:id", deleteUser)
	g := e.Group("/g")
	g.GET("/*", plain)
}

func register(r chi.Router) {
	r.Get("/param", plain)
}

func notRoutes(client *Client) {
	client.Get("some-key", plain)
	client.Post("/x")
}
`
const GO_HANDLERS = `package main

import "net/http"

type Handler struct{}

func (h *Handler) Item(w http.ResponseWriter, r *http.Request) {}

func getOrder(w http.ResponseWriter, r *http.Request)    {}
func plain(w http.ResponseWriter, r *http.Request)       {}
func getUser(w http.ResponseWriter, r *http.Request)     {}
func deleteUser(w http.ResponseWriter, r *http.Request)  {}
func createOrder(w http.ResponseWriter, r *http.Request) {}
func helper()                                            {}
`
// Neither net/http nor a router: the same calls are no routes.
const GO_QUIET = `package quiet

func f(r Router) { r.Get("/a", h); r.HandleFunc("/b", h) }
`
// Gorilla names its verb after the call: not read.
const GO_GORILLA = `package gor

import "net/http"

func g(r Router) { r.HandleFunc("/gorilla", h).Methods("GET") }
var _ = http.StatusOK
`

type Dump = { endpoints: string[]; exposes: string[]; unresolved: Array<{ from: string; why?: string; line: number }>; rows: ReturnType<typeof rows> }
/** The endpoints, and each resolved `exposes` as `endpoint -> handler`, of the one repository in a data directory. */
const dump = (dataDir: string): Dump => withSnapshot(dataDir, (db) => {
  const exposes = rows(db, 'exposes')
  return {
    endpoints: (db.prepare("select qualified_name from symbol where kind = 'endpoint'").pluck().all() as string[]).sort(),
    exposes: exposes.filter((r) => r.resolution === 'resolved').map((r) => `${r.from} -> ${r.to}`).sort(),
    unresolved: exposes.filter((r) => r.resolution !== 'resolved').map((r) => ({ from: r.from, ...(r.detail?.why ? { why: r.detail.why } : {}), line: r.line })),
    rows: exposes,
  }
})
const sorted = (xs: string[]) => [...xs].sort()

describe('#877 Spring controller mappings are endpoints that expose their methods (Java)', () => {
  let d: Dump, dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'j/pom.xml': '<project/>', 'j/src/main/java/shop/OrderController.java': JAVA, 'j/src/main/java/other/Looks.java': NOT_SPRING }))
    d = dump(dataDir)
  }, 300000)

  it('FR9430 a mapping on a method of a @RestController is an endpoint `VERB path` that exposes the method: resolved, rule spring_route, read as inferred; a class that is no controller and an interface read none', () => {
    expect(d.exposes).toEqual(sorted([
      'ANY orders/any -> shop.OrderController.any', 'DELETE orders/{id} -> shop.OrderController.delete', 'GET orders -> shop.OrderController.all',
      'GET orders/files/{*rest} -> shop.OrderController.files', 'GET orders/two -> shop.OrderController.two', 'GET orders/wild/{*} -> shop.OrderController.wild',
      'GET orders/{id} -> shop.OrderController.get', 'HEAD orders/two -> shop.OrderController.two', 'PATCH orders/a -> shop.OrderController.patch',
      'PATCH orders/b -> shop.OrderController.patch', 'POST orders/search -> shop.OrderController.search', 'PUT orders/base/x -> shop.OrderController.put',
    ]))
    expect(d.endpoints).toEqual(sorted(d.exposes.map((e) => e.split(' -> ')[0]!).filter((e, i, all) => all.indexOf(e) === i)))
    const row = d.rows.find((r) => r.from === 'GET orders/{id}')!
    expect(row).toMatchObject({ origin: 'syntax', resolution: 'resolved', line: 8, detail: { rule: 'spring_route' } })
    expect(row.detail!.inferred).toBeTruthy()
  })

  it('FR9431 the class-level @RequestMapping prefix is joined to each path, an array of paths is an endpoint each, and a mapping without a path is the prefix itself', () => {
    expect(d.endpoints).toEqual(expect.arrayContaining(['PATCH orders/a', 'PATCH orders/b', 'GET orders']))
  })

  it('FR9432 @RequestMapping with `method` is one endpoint per request method it lists (the issue\'s `POST /orders/search`), and one without is ANY; @PostMapping, @PutMapping, @DeleteMapping and @PatchMapping name their verbs', () => {
    expect(d.endpoints.filter((e) => e.startsWith('POST') || e.endsWith('orders/two') || e.startsWith('ANY'))).toEqual(sorted(['ANY orders/any', 'GET orders/two', 'HEAD orders/two', 'POST orders/search']))
    expect(d.endpoints).toEqual(expect.arrayContaining(['DELETE orders/{id}', 'PATCH orders/a', 'PUT orders/base/x']))
  })

  it('FR9433 a path parameter keeps its name without its pattern (`{id:\\d+}` is `{id}`), `{*rest}` is a catch-all with its name, and `**` is `{*}`', () => {
    expect(d.endpoints).toEqual(expect.arrayContaining(['GET orders/{id}', 'GET orders/files/{*rest}', 'GET orders/wild/{*}']))
    expect(d.endpoints.filter((e) => e.includes('\\') || e.includes(':'))).toEqual([])
  })

  it('FR9434 a path that is not a string literal, a constant of the same file or a `+` of those leaves an unresolved exposes on the method, with its reason; a constant joins', () => {
    expect(d.endpoints).toContain('PUT orders/base/x')
    expect(d.unresolved).toEqual([{ from: 'shop.OrderController.other', why: 'the mapping path is not a string literal or a constant of the file', line: 16 }])
  })

  it('FR9435 a file that does not mention org.springframework reads no route, whatever annotations it writes', () => {
    expect(d.rows.filter((r) => r.path.endsWith('Looks.java'))).toEqual([])
    expect(d.endpoints.filter((e) => e.includes('x/y'))).toEqual([])
  })
})

describe('#877 Spring controller mappings are endpoints that expose their methods (Kotlin)', () => {
  let d: Dump
  beforeAll(async () => {
    const { dataDir } = await indexedRepo({ 'settings.gradle.kts': 'include("app")\n', 'app/build.gradle.kts': '', 'app/src/main/kotlin/shop/OrderController.kt': KT })
    d = dump(dataDir)
  }, 300000)

  it('FR9436 the same mappings in Kotlin: a constant prefix, a `[...]` or arrayOf list of paths, a companion constant, `method = [RequestMethod.POST]`, and a mapping with no path; a template string is unresolved', () => {
    expect(d.exposes).toEqual(sorted([
      'DELETE kt/orders -> shop.OrderController.d', 'GET kt/orders/e -> shop.OrderController.e', 'GET kt/orders/{id} -> shop.OrderController.get',
      'POST kt/orders/d -> shop.OrderController.c', 'POST kt/orders/in/c -> shop.OrderController.c', 'POST kt/orders/search -> shop.OrderController.search',
    ]))
    expect(d.unresolved).toEqual([{ from: 'shop.OrderController.interpolated', why: 'the mapping path is not a string literal or a constant of the file', line: 25 }])
    expect(d.rows[0]).toMatchObject({ resolution: 'resolved', origin: 'syntax', detail: { rule: 'spring_route' } })
  })
})

describe('#878 Go net/http, gin, chi and echo routes are endpoints that expose their handlers', () => {
  let d: Dump, dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': GO_MAIN, 'handlers.go': GO_HANDLERS, 'quiet/quiet.go': GO_QUIET, 'gor/gor.go': GO_GORILLA }))
    d = dump(dataDir)
  }, 300000)

  it('FR9450 net/http: `HandleFunc("GET /orders/{id}", h)` is `GET orders/{id}`, a pattern without a method is ANY, a host is dropped, `{name...}` is `{*name}`, and http.HandlerFunc(h) is h', () => {
    expect(d.exposes).toEqual(expect.arrayContaining([
      'GET goods/{id} -> handlers:getOrder', 'ANY x -> handlers:plain', 'ANY h -> handlers:plain', 'POST inline/{*name} -> main:mux.HandleFunc("POST /inline/{name...}")',
    ]))
  })

  it('FR9451 gin: verbs and Any, Handle(method, path), `:id` as `{id}`, `*path` as `{*path}`, and Group prefixes joined through the variables of the same function (a constant too)', () => {
    expect(d.exposes).toEqual(expect.arrayContaining([
      'POST v1/orders -> handlers:createOrder', 'GET v1/api/admin/users/{id} -> handlers:getUser', 'GET files/{*path} -> handlers:getOrder',
      'ANY any -> handlers:plain', 'DELETE handled -> handlers:plain',
    ]))
  })

  it('FR9452 chi: Get and the other verbs, Route nesting joins its prefixes, Group(func) and With add none, Method(verb, path), and `{id:[0-9]+}` is `{id}`', () => {
    expect(d.exposes).toEqual(expect.arrayContaining([
      'GET users/{id} -> handlers:getUser', 'GET api/items/{id} -> handlers:Handler.Item', 'DELETE api/nested/{x} -> handlers:plain',
      'POST api/grouped -> handlers:plain', 'PATCH m -> handlers:plain',
    ]))
  })

  it('FR9453 echo: `DELETE("/users/:id", h)` is `DELETE users/{id}`, a Group prefix is joined, and `/*` is `{*}`', () => {
    expect(d.exposes).toEqual(expect.arrayContaining(['DELETE users/{id} -> handlers:deleteUser', 'GET g/{*} -> handlers:plain']))
    expect(d.endpoints).toEqual(sorted([
      'ANY any', 'ANY h', 'ANY x', 'DELETE api/nested/{x}', 'DELETE handled', 'DELETE users/{id}', 'GET api/items/{id}', 'GET files/{*path}', 'GET g/{*}', 'GET goods/{id}',
      'GET param', 'GET users/{id}', 'GET v1/api/admin/users/{id}', 'PATCH m', 'POST api/grouped', 'POST inline/{*name}', 'POST v1/orders',
    ]))
  })

  it('FR9454 a handler another file of the package declares is bound by name (resolved, rule go_route, inferred name_match, bound_by the rule that found it), a method value through its receiver, and an inline func becomes a function symbol named after its registration whose calls are its own', () => {
    const row = d.rows.find((r) => r.from === 'GET goods/{id}')!
    expect(row).toMatchObject({ resolution: 'resolved', origin: 'syntax', detail: { rule: 'go_route', inferred: 'name_match', bound_by: 'go_same_package', callee: 'getOrder' } })
    expect(d.rows.find((r) => r.from === 'GET api/items/{id}')).toMatchObject({ to: 'handlers:Handler.Item', detail: { rule: 'go_route', qualifier: 'h', inferred: 'name_match' } })
    withSnapshot(dataDir, (db) => {
      expect(db.prepare("select kind from symbol where qualified_name = ?").pluck().all('main:mux.HandleFunc("POST /inline/{name...}")')).toEqual(['function'])
      expect(rows(db, 'calls').filter((r) => r.from.startsWith('main:mux.HandleFunc(')).map((r) => `${r.from} -> ${r.candidates.map((c) => c.split('@').join(' in '))}`)).toEqual(['main:mux.HandleFunc("POST /inline/{name...}") -> handlers:helper in handlers.go'])
      expect(rows(db, 'calls').filter((r) => r.from === 'main:netHTTP' && r.detail?.callee === 'helper')).toEqual([])
    })
  })

  it('FR9455 a pattern that is not a literal stays unresolved on the function that registers it, with its reason; a router that is a parameter is read, and says so', () => {
    expect(d.unresolved).toEqual([{ from: 'main:netHTTP', why: 'the route pattern is not a string literal or a constant of the file', line: 18 }])
    expect(d.rows.find((r) => r.from === 'GET param')!.detail!.router).toMatch(/parameter/)
    expect(d.rows.find((r) => r.from === 'GET users/{id}' && r.to === 'handlers:getUser')!.detail!.router).toBeUndefined()
  })

  it('FR9456 a call that is no route is none: a client\'s Get with a key, a call without a handler, a file that imports no router, and gorilla\'s `HandleFunc(...).Methods(...)`', () => {
    expect(d.rows.filter((r) => /quiet|gor/.test(r.path))).toEqual([])
    expect(d.endpoints.filter((e) => /some-key|gorilla|quiet/.test(e))).toEqual([])
    expect(d.rows.filter((r) => r.path === 'main.go' && r.line >= 66)).toEqual([])
  })
})

describe('#877 #878 the syntax adapter version', () => {
  it('FR9464 the syntax adapter is at least 0.8.1, as it emits routes a 0.8.0 index lacks', () => {
    const v = /^const VERSION = '(\d+)\.(\d+)\.(\d+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters/syntax/src/main.ts'), 'utf8'))!.slice(1).map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(8001)
  })
})

/** The link file of a workspace of repositories built from files, with each link as `source -> target`. */
function linked(repos: Record<string, Record<string, string>>): string[] {
  const dataDir = tmpDir(), dirs = Object.entries(repos).map(([name, files]) => {
    const dir = tmpDir(`pm-routes-${name}-`)
    for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text) }
    return { name, dir }
  })
  const run = (args: string[]) => { const r = cli(['--data-dir', dataDir, ...args]); expect(r.status, r.stderr).toBe(0); return r }
  run(['init'])
  for (const { name, dir } of dirs) run(['repo', 'add', dir, '--name', name])
  for (const { dir } of dirs) run(['index', dir])
  run(['workspace', 'add', 'mesh', ...dirs.map((x) => x.dir)])
  const id = /^link file (link_\w+)/.exec(run(['workspace', 'link', 'mesh']).stdout)![1]!
  const db = new Database(path.join(dataDir, 'links', `${id}.db`), { readonly: true, fileMustExist: true })
  try {
    const members = db.prepare('select repository_id, snapshot_id, name from member').all() as Array<{ repository_id: string; snapshot_id: string; name: string }>
    const catalog = Catalog.open(dataDir)
    const names = (repo: string | null, sym: string | null) => {
      if (!repo || !sym) return null
      const s = new Database(snapshotFile(catalog, catalog.snapshot(members.find((m) => m.repository_id === repo)!.snapshot_id)!), { readonly: true })
      try { return s.prepare('select qualified_name from symbol where id = ?').pluck().get(sym) as string } finally { s.close() }
    }
    try {
      return (db.prepare("select * from link where rule = 'http_route' order by source_symbol_id").all() as Array<Record<string, string | number | null>>)
        .map((l) => `${members.find((m) => m.repository_id === l.source_repository_id)!.name}:${names(l.source_repository_id as string, l.source_symbol_id as string)} -> ${l.target_repository_id ? `${members.find((m) => m.repository_id === l.target_repository_id)!.name}:${names(l.target_repository_id as string, l.target_symbol_id as string)}` : 'none'} ${l.resolution} ${l.confidence}`).sort()
    } finally { catalog.close() }
  } finally { db.close() }
}

describe('#877 #878 a client in another repository links to the endpoints these routes declare', () => {
  it('FR9460 FR9461 a Python client\'s calls link to the Spring and the Go endpoints of two other repositories, and find_entry_points lists the endpoints and find_unused leaves their handlers', async () => {
    const client = `import httpx


def order(oid):
    return httpx.get(f"/orders/{oid}")


def search():
    return httpx.post("/orders/search")


def create():
    return httpx.post("/v1/orders")


def user(uid):
    return httpx.get(f"/users/{uid}")


def remove(uid):
    return httpx.delete(f"/users/{uid}")
`
    const links = linked({
      client: { 'client.py': client },
      java: { 'pom.xml': '<project/>', 'src/main/java/shop/OrderController.java': JAVA },
      golang: { 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': GO_MAIN, 'handlers.go': GO_HANDLERS },
    })
    expect(links).toEqual(sorted([
      'client:client:order -> java:GET orders/{id} resolved 1', 'client:client:search -> java:POST orders/search resolved 1',
      'client:client:create -> golang:POST v1/orders resolved 1', 'client:client:user -> golang:GET users/{id} resolved 1', 'client:client:remove -> golang:DELETE users/{id} resolved 1',
    ]))
  }, 600000)

  it('FR9462 find_entry_points lists each endpoint, and find_unused reads a Go handler a route exposes as reached by the framework, not as unused', async () => {
    const { dataDir } = await indexedRepo({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': GO_MAIN, 'handlers.go': GO_HANDLERS, 'j/pom.xml': '<project/>', 'j/src/main/java/shop/OrderController.java': JAVA })
    const entries = tool(dataDir, 'find_entry_points', {}).data.entries as Array<{ name: string | null; reason: string }>
    const endpoints = entries.filter((e) => e.reason === 'endpoint').map((e) => e.name)
    expect(endpoints).toEqual(expect.arrayContaining(['GET orders/{id}', 'POST orders/search', 'GET goods/{id}', 'GET users/{id}', 'POST v1/orders', 'DELETE users/{id}']))
    const checked = tool(dataDir, 'find_unused', {}).data.symbols as Array<{ qualified_name: string; group: string; by?: string }>
    for (const handler of ['handlers:getOrder', 'handlers:plain', 'handlers:getUser', 'handlers:deleteUser', 'handlers:createOrder']) expect(checked.find((s) => s.qualified_name === handler)).toMatchObject({ group: 'reachable_only_by', by: 'framework' })
    // What no route exposes is unused: the function that registers them, which nothing calls.
    expect(checked.find((s) => s.qualified_name === 'main:register')).toMatchObject({ group: 'unused' })
  }, 600000)
})
