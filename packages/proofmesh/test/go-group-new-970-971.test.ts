import { createRequire } from 'node:module'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, withSnapshot } from './helpers.js'

// #970 a Go Group with arguments after its closure keeps its prefix (FR10060 to FR10062) and #971 a call inside Go 1.26 new(expr) is recorded (FR10063 to FR10066);
// FR10062 and FR10066 are the traceability of each group, FR10067 the adapter version.
const endpoints = (dataDir: string) => withSnapshot(dataDir, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint'").pluck().all() as string[]).sort())

const ROUTER = `package web

import (
	"net/http"

	"github.com/go-chi/chi/v5/middleware"
)

type Router struct{}

func (r *Router) Group(p string, fn func(), mw ...func(http.Handler) http.Handler) {}
func (r *Router) Get(p string, h http.HandlerFunc)                                  {}
func (r *Router) Post(p string, h http.HandlerFunc)                                 {}

func reqSignOut(next http.Handler) http.Handler { return next }
func scopes(names ...string) func(http.Handler) http.Handler { return reqSignOut }

func Routes(m *Router) {
	_ = middleware.Logger
	m.Group("/user", func() {
		m.Post("/login", signIn)
		m.Group("/two_factor", func() {
			m.Post("/scratch", signIn)
		}, scopes("a"), reqSignOut)
	}, reqSignOut)
	m.Group("/repos", func() { m.Get("/search", signIn) }, scopes("read"))
	m.Group("/acct", func() { m.Post("/y", signIn) })
}

func signIn(w http.ResponseWriter, r *http.Request) {}
`

describe('#970 a Go Group with arguments after its closure keeps its prefix', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'web/routes.go': ROUTER })) }, 300000)

  it('FR10060 the prefix is joined whether the closure is last or middleware follows it, a call or several, and at every nesting level', () => {
    expect(endpoints(dataDir)).toEqual(['GET repos/search', 'POST acct/y', 'POST user/login', 'POST user/two_factor/scratch'])
  }, 240000)

  it('FR10061 a group with nothing after the closure is as before', () => {
    expect(endpoints(dataDir)).toContain('POST acct/y')
    expect(endpoints(dataDir)).not.toContain('POST login')
  }, 240000)
})

describe('#971 a call inside new(expr) is recorded', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'go.mod': 'module example.com/shop\n\ngo 1.26\n',
      'p/p.go': `package p

type Opts struct{ Logger *bool }

func Helper() bool      { return true }
func Wrapped(n int) int { return n }
func Other() int        { return 1 }
func Plain() *int       { return new(int) }
func F() *bool          { return new(Helper()) }
func G() *int           { return new(Wrapped(Other())) }
func H() Opts           { return Opts{Logger: new(Helper())} }
`,
    }))
  }, 300000)

  const calls = () => withSnapshot(dataDir, (db) => rows(db, 'calls').map((r) => `${r.from} -> ${r.to ?? r.detail?.callee}`).sort())

  it('FR10063 the function holding new(Helper()) is a caller of Helper, in a return and in a composite literal', () => {
    expect(calls().filter((c) => c.endsWith('Helper')).map((c) => c.split(' ')[0]!.split(/[.:]/).pop())).toEqual(['F', 'H'])
  }, 240000)

  it('FR10064 calls nested in the argument are all recorded', () => {
    expect(calls().filter((c) => /(Wrapped|Other)$/.test(c)).map((c) => c.split(' ')[0]!.split(/[.:]/).pop())).toEqual(['G', 'G'])
  }, 240000)

  it('FR10065 new(T) with a type argument records no call of a function', () => {
    expect(calls().filter((c) => c.includes('Plain') && !c.endsWith(' -> new'))).toEqual([])
  }, 240000)

  it('FR10067 the syntax adapter is at least 0.8.6', () => {
    const main = createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax')
    const out = spawnSync(process.execPath, [main], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspace: path.dirname(main), files: [] } }) + '\n', encoding: 'utf8', timeout: 20000 })
    const [a, b, c] = (JSON.parse(out.stdout.split('\n')[0]!) as { result: { adapter: { version: string } } }).result.adapter.version.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c! >= 8006).toBe(true)
  })
})
