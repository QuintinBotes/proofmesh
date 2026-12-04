import { createRequire } from 'node:module'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, withSnapshot } from './helpers.js'

// #1012 Go routes through a Combo chain (FR10453 is the traceability of each): FR10450 the verbs of the chain are endpoints under the group prefix and the Combo's path, FR10451 the last argument is the handler (middleware before it).
const ROUTER = `package web

import (
	"net/http"

	"github.com/go-chi/chi/v5/middleware"
)

type Router struct{}
type Combo struct{}

func (r *Router) Group(p string, fn func(), mw ...func(http.Handler) http.Handler) {}
func (r *Router) Combo(p string, mw ...func(http.Handler) http.Handler) *Combo     { return nil }
func (c *Combo) Get(h http.HandlerFunc) *Combo                                      { return c }
func (c *Combo) Post(h ...http.HandlerFunc) *Combo                                  { return c }
func (c *Combo) Delete(h ...http.HandlerFunc) *Combo                                { return c }

func mw(w http.ResponseWriter, r *http.Request) {}

func Routes(m *Router) {
	_ = middleware.Logger
	m.Group("/milestones", func() {
		m.Combo("").Get(listMilestones).
			Post(mw, mw, createMilestone)
		m.Combo("/{id}").Delete(removeMilestone)
	})
}

func listMilestones(w http.ResponseWriter, r *http.Request)  {}
func createMilestone(w http.ResponseWriter, r *http.Request) {}
func removeMilestone(w http.ResponseWriter, r *http.Request) {}
`

describe('#1012 a Go Combo chain registers one endpoint per verb', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'web/routes.go': ROUTER })) }, 300000)

  it('FR10450 each verb of the chain is an endpoint at the group prefix and the Combo path', () => {
    const names = withSnapshot(dataDir, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint'").pluck().all() as string[]).sort())
    expect(names).toEqual(['DELETE milestones/{id}', 'GET milestones', 'POST milestones'])
  }, 240000)

  it('FR10451 the handler is the last argument of the verb call', () => {
    const found = withSnapshot(dataDir, (db) => rows(db, 'exposes'))
    expect(found.map((r) => `${r.from} ${String(r.to ?? r.detail?.callee).split(/[.:]/).pop()}`).sort()).toEqual(['DELETE milestones/{id} removeMilestone', 'GET milestones listMilestones', 'POST milestones createMilestone'])
  }, 240000)

  it('FR10452 the syntax adapter is at least 0.8.7', () => {
    const main = createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax')
    const out = spawnSync(process.execPath, [main], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { workspace: path.dirname(main), files: [] } }) + '\n', encoding: 'utf8', timeout: 20000 })
    const [a, b, c] = (JSON.parse(out.stdout.split('\n')[0]!) as { result: { adapter: { version: string } } }).result.adapter.version.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c! >= 8007).toBe(true)
  })
})
