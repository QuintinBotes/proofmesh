// #1153 Rails `draw(:name)` inlines config/routes/name.rb (FR11360 to FR11362).
import { describe, expect, it } from 'vitest'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

const files = (routes: string, api: Record<string, string> = { 'config/routes/api.rb': "namespace :api do\n  resources :orders, only: [:index, :show]\nend\n" }) => ({
  'config/routes.rb': routes,
  ...api,
  'app/controllers/api/orders_controller.rb': 'module Api\n  class OrdersController\n    def index; end\n    def show; end\n  end\nend\n',
  'app/controllers/health_controller.rb': 'class HealthController\n  def index; end\n  def show; end\nend\n',
})
const exposes = (dataDir: string) => withSnapshot(dataDir, (db) => db.prepare(`select s.qualified_name src, t.qualified_name dst, a.resolution, a.detail, f.path, e.start_line line from assertion a join symbol s on s.id = a.source_id left join symbol t on t.id = a.target_id
  join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'exposes' and a.adapter = 'syntax' order by src, line`).all() as Array<{ src: string; dst: string | null; resolution: string; detail: string; path: string; line: number }>)

describe('FR11360 to FR11362 draw(:name) reads config/routes/name.rb (#1153)', () => {
  it('FR11360 a drawn file is read in the calling scope, in the drawn file, and counted once', async () => {
    const { dataDir } = await indexedRepo(files("Rails.application.routes.draw do\n  get 'health', to: 'health#show'\n  draw(:api)\nend\n"))
    const rows = exposes(dataDir)
    expect(rows.map((r) => [r.src, r.path, r.line, r.resolution, r.dst?.split(':')[1]])).toEqual([
      ['GET api/orders', 'config/routes/api.rb', 2, 'resolved', 'Api.OrdersController.index'],
      ['GET api/orders/{id}', 'config/routes/api.rb', 2, 'resolved', 'Api.OrdersController.show'],
      ['GET health', 'config/routes.rb', 2, 'resolved', 'HealthController.show'],
    ])
    expect(rows.every((r) => JSON.parse(r.detail).rule === 'rails_route')).toBe(true)
    // The drawn file is still indexed for its own symbols.
    expect((withSnapshot(dataDir, (db) => db.prepare("select count(*) n from file where path = 'config/routes/api.rb'").get()) as { n: number }).n).toBe(1)
    expect((tool(dataDir, 'find_entry_points', { limits: { max_rows: 50 } }).data.entries as Array<{ name: string }>).map((e) => e.name)).toContain('GET api/orders/{id}')
  }, 240000)

  it('FR11360 the string form, a draw inside a scope and a nested draw are followed, and a cycle stops', async () => {
    const { dataDir } = await indexedRepo(files("Rails.application.routes.draw do\n  scope path: 'v1' do\n    draw 'api'\n  end\nend\n", {
      'config/routes/api.rb': "draw(:more)\nget 'ping', to: 'health#show'\n",
      'config/routes/more.rb': "draw(:api)\nget 'pong', to: 'health#index'\n",
    }))
    const rows = exposes(dataDir)
    expect(rows.filter((r) => r.resolution === 'resolved').map((r) => r.src).sort()).toEqual(['GET v1/ping', 'GET v1/pong'])
    expect(rows.filter((r) => r.resolution === 'unresolved').map((r) => JSON.parse(r.detail).why)).toEqual(['draw(api) loads config/routes/api.rb again while it is being drawn'])
  }, 240000)

  it('FR11361 a missing drawn file stays unresolved and names the draw call and file', async () => {
    const { dataDir } = await indexedRepo(files("Rails.application.routes.draw do\n  draw(:missing)\nend\n", {}))
    expect(exposes(dataDir).map((r) => [r.resolution, JSON.parse(r.detail).why])).toEqual([['unresolved', 'draw(missing) cannot read config/routes/missing.rb']])
  }, 240000)
})
