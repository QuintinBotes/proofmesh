import { describe, expect, it } from 'vitest'
import { indexedRepo, withSnapshot } from './helpers.js'

// #528: Hono routes are endpoints linked to their handlers.
describe('Hono routes', () => {
  it('records each route as an endpoint exposing its handler, under sub-app mounts', async () => {
    const { dataDir } = await indexedRepo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true }, include: ['src'] }),
      'src/handlers.ts': 'export function createUser(): string {\n  return "u"\n}\nexport function getUser(id: string): string {\n  return id\n}\n',
      'src/admin.ts': "import { Hono } from 'hono'\nexport const admin = new Hono()\nadmin.delete('/users/:id', () => 'gone')\n",
      'src/app.ts': "import { Hono } from 'hono'\nimport { admin } from './admin'\nimport { createUser, getUser } from './handlers'\nconst app = new Hono()\napp.get('/users/:id', (c) => c.json(getUser(c.req.param('id'))))\napp.post('/users', createUser)\napp.route('/admin', admin)\nexport default app\n",
    })
    const rows = withSnapshot(dataDir, (db) => (db.prepare("select e.qualified_name as endpoint, h.name as handler from assertion a join symbol e on e.id = a.source_id join symbol h on h.id = a.target_id where a.type = 'exposes' and a.resolution = 'resolved' order by e.qualified_name").all() as Array<{ endpoint: string; handler: string }>))
    expect(rows.map((r) => r.endpoint)).toEqual(['DELETE admin/users/{id}', 'GET users/{id}', 'POST users'])
    expect(rows.find((r) => r.endpoint === 'POST users')!.handler).toBe('createUser')
  }, 180000)
})
