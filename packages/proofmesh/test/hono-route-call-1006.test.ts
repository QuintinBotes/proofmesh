import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #1006: app.route(prefix, makeRoutes()) mounts the returned sub-app under the prefix.
describe('Hono route mounted from a function call', () => {
  it('FR10380 FR10381 prefixes the routes of a returned sub-app', async () => {
    const { dataDir } = await indexedRepo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true }, include: ['src'] }),
      'src/widgets.ts': "import { Hono } from 'hono'\nexport function listWidgets(c: any) { return c.json([]) }\nexport function createWidgetRoutes() {\n  const routes = new Hono()\n  routes.get('/', listWidgets)\n  routes.get('/count', (c: any) => c.json(0))\n  return routes\n}\nexport const makeOther = () => {\n  const o = new Hono()\n  o.get('/x', listWidgets)\n  return o\n}\n",
      'src/app.ts': "import { Hono } from 'hono'\nimport { createWidgetRoutes, makeOther } from './widgets'\nexport const app = new Hono()\napp.route('/widgets', createWidgetRoutes())\napp.route('/other', makeOther())\n",
    })
    const rows = withSnapshot(dataDir, (db) => (db.prepare("select e.qualified_name as endpoint from assertion a join symbol e on e.id = a.source_id where a.type = 'exposes' and a.resolution = 'resolved' order by e.qualified_name").all() as Array<{ endpoint: string }>))
    expect(rows.map((r) => r.endpoint)).toEqual(['GET other/x', 'GET widgets', 'GET widgets/count'])
  }, 180000)
})
