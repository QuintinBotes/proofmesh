import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, rows, tool, withSnapshot } from './helpers.js'

// #946 a Kubernetes value that starts with {{ }} (FR9920 to FR9923), #947 a Go Group closure with no router parameter (FR9930 to FR9931) and #948 the nested
// parameter of a Rails or Laravel resource named by a word in -ses (FR9935 to FR9936); FR9924, FR9932 and FR9937 are the traceability of each group.
const endpoints = (dataDir: string) => withSnapshot(dataDir, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint'").pluck().all() as string[]).sort())

const DEPLOYMENT = (name: string, image: string) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      containers:
      - name: ${name}
        image: ${image}
`

describe('#946 a Helm value that starts with {{ }} does not drop its document', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'chart/templates/api-deployment.yaml': DEPLOYMENT('api', '{{ .Values.registry }}/shop-api:{{ .Values.tag }}'),
      'chart/templates/worker-deployment.yaml': DEPLOYMENT('worker', '"{{ .Values.registry }}/shop-worker:{{ .Values.tag }}"'),
      'chart/templates/api-service.yaml': 'apiVersion: v1\nkind: Service\nmetadata:\n  name: api\nspec:\n  selector:\n    app: api\n  ports:\n  - port: 80\n',
      'chart/templates/named.yaml': DEPLOYMENT('{{ .Release.Name }}-extra', 'shop/extra:1'),
    }))
  }, 300000)

  it('FR9920 a document with an unquoted value that starts with {{ }} is read for its literal kind and name, and no image is taken from inside {{ }}', () => {
    withSnapshot(dataDir, (db) => {
      const sym = db.prepare("select kind, name, signature from symbol where kind in ('workload', 'service') order by name, kind").all() as Array<{ kind: string; name: string; signature: string }>
      expect(sym.map((s) => `${s.kind} ${s.name}`)).toEqual(['service api', 'workload api', 'workload worker'])
      expect(JSON.stringify(sym)).not.toContain('.Values')
      expect(JSON.stringify(sym)).not.toContain('')
    })
  }, 240000)

  it('FR9921 a Service whose selector matches that workload exposes it', () => {
    withSnapshot(dataDir, (db) => {
      const e = rows(db, 'exposes').filter((r) => r.from.endsWith('Service/api'))
      expect(e.map((r) => [r.resolution, r.to?.endsWith('Deployment/api') ?? false])).toEqual([['resolved', true]])
    })
  }, 240000)

  it('FR9922 a document that still cannot be read stays unread, and the file says so', () => {
    withSnapshot(dataDir, (db) => {
      expect(db.prepare("select count(*) from symbol where name like '%extra%'").pluck().get()).toBe(0)
      expect(db.prepare("select disposition_detail from file where path = 'chart/templates/named.yaml'").pluck().get()).toBe('templated:helm')
    })
  }, 240000)

  it('FR9923 find_symbols for workloads says that templated manifests are read in part', () => {
    const answer = tool(dataDir, 'find_symbols', { kinds: ['workload'] })
    expect(JSON.stringify(answer.limitations)).toContain('Kubernetes manifests written with {{ }}')
  }, 240000)
})

const GO_ROUTER = `package web

import "net/http"

type Router struct{ prefix string; mux *http.ServeMux }

func (r *Router) Group(prefix string, fn func()) { old := r.prefix; r.prefix += prefix; fn(); r.prefix = old }
func (r *Router) Get(path string, h http.HandlerFunc)  { r.mux.HandleFunc("GET "+r.prefix+path, h) }
func (r *Router) Post(path string, h http.HandlerFunc) { r.mux.HandleFunc("POST "+r.prefix+path, h) }
`
const GO_ROUTES = `package web

import (
	"net/http"

	"github.com/go-chi/chi/v5/middleware"
)

const base = "/api"

func Register(m *Router, dynamic string) {
	_ = middleware.Logger
	m.Get("/user/login", SignIn)
	m.Group("/user", func() {
		m.Post("/login", SignInPost)
		m.Group("/two_factor", func() {
			m.Post("/scratch", Scratch)
		})
	})
	m.Group(base, func() { m.Get("/status", Status) })
	m.Group(dynamic, func() { m.Get("/guess", Guess) })
}

func SignIn(w http.ResponseWriter, r *http.Request)     {}
func SignInPost(w http.ResponseWriter, r *http.Request) {}
func Scratch(w http.ResponseWriter, r *http.Request)    {}
func Status(w http.ResponseWriter, r *http.Request)     {}
func Guess(w http.ResponseWriter, r *http.Request)      {}
`

describe('#947 a Go Group closure with no router parameter keeps its prefix', () => {
  let dataDir: string
  beforeAll(async () => { ;({ dataDir } = await indexedRepo({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'web/router.go': GO_ROUTER, 'web/routes.go': GO_ROUTES })) }, 300000)

  it('FR9930 the prefixes of the enclosing groups are joined, nested and by a constant of the file', () => {
    expect(endpoints(dataDir)).toEqual(expect.arrayContaining(['GET api/status', 'GET user/login', 'POST user/login', 'POST user/two_factor/scratch']))
    expect(endpoints(dataDir)).not.toContain('POST login')
  }, 240000)

  it('FR9931 a prefix that is not a literal gives an unresolved exposes with the reason and no endpoint with a guessed path', () => {
    expect(endpoints(dataDir)).not.toContain('GET guess')
    withSnapshot(dataDir, (db) => {
      const un = rows(db, 'exposes').filter((r) => r.resolution !== 'resolved')
      expect(un.map((r) => r.detail?.why)).toEqual(['a group prefix is not a string literal or a constant of the file'])
    })
  }, 240000)
})

describe('#948 the nested parameter follows the singular rules of the framework', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({
      'config/routes.rb': `Rails.application.routes.draw do
  resources :statuses, only: [:show] do
    resources :replies, only: [:index]
  end
  resources :categories, only: [] do
    resources :boxes, only: [:index]
  end
  resources :addresses, only: [] do
    resources :notes, only: [:index]
  end
  resources :aliases, only: [] do
    resources :stars, only: [:index]
  end
  resources :buses, only: [] do
    resources :stops, only: [:index]
  end
end
`,
      'routes/api.php': "<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::apiResource('statuses.replies', ReplyController::class);\n",
    }))
  }, 300000)

  it('FR9935 Rails: statuses, addresses, aliases and buses singularize as ActiveSupport does, and categories still gives category', () => {
    const e = endpoints(dataDir)
    expect(e).toEqual(expect.arrayContaining(['GET statuses/{status_id}/replies', 'GET addresses/{address_id}/notes', 'GET aliases/{alias_id}/stars', 'GET buses/{bus_id}/stops', 'GET categories/{category_id}/boxes', 'GET statuses/{id}']))
    expect(e.filter((x) => /(statuse|addresse|aliase|buse)_id/.test(x))).toEqual([])
  }, 240000)

  it('FR9936 Laravel: the nested apiResource parameter of statuses is {status}', () => {
    expect(endpoints(dataDir)).toEqual(expect.arrayContaining(['GET api/statuses/{status}/replies']))
  }, 240000)
})
