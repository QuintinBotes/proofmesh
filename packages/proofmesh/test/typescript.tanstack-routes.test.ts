import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool, withSnapshot } from './helpers.js'

describe('FR11150 to FR11153 TanStack Router file routes are endpoints and entry points on fixtures/ts-tanstack', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedDataDir(fixtureRepo('ts-tanstack')))
  }, 180000)

  it('FR11150 FR11151 createFileRoute and createLazyFileRoute from @tanstack name an endpoint by path ($x is {x}, a bare $ a splat) that exposes the Route constant; a local function of that name is none', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select s.qualified_name as name, f.path from symbol s join file f on f.id = s.file_id where s.kind = 'endpoint' and s.id in (select source_id from assertion where type = 'exposes' and resolution = 'resolved') order by s.qualified_name").all()
      expect(rows).toEqual([
        { name: 'ROUTE /', path: 'src/routes/index.tsx' },
        { name: 'ROUTE / (layout _shell)', path: 'src/routes/_shell.tsx' },
        { name: 'ROUTE / (root)', path: 'src/routes/__root.tsx' },
        { name: 'ROUTE files/{*splat} (lazy)', path: 'src/routes/files.$.tsx' },
        { name: 'ROUTE orders/{orderId}', path: 'src/routes/orders/$orderId.tsx' },
        { name: 'ROUTE settings', path: 'src/routes/_shell.settings.tsx' },
        { name: 'ROUTE settings/', path: 'src/routes/_shell.settings.index.tsx' },
        { name: 'ROUTE settings/ (lazy)', path: 'src/routes/_shell.settings.index.lazy.tsx' },
        { name: 'ROUTE where as any', path: 'src/routes/dynamic.tsx' },
      ])

    })
  })

  it('FR11151 a path that is not a string literal still makes the module a route, named by the expression, with path_read false', () => {
    withSnapshot(dataDir, (db) => {
      const row = db.prepare("select s.qualified_name as name, a.detail from assertion a join symbol s on s.id = a.source_id where a.type = 'exposes' and a.resolution = 'resolved' and s.qualified_name like '%where%'").get() as { name: string; detail: string }
      expect(row.name).toBe('ROUTE where as any')
      expect(JSON.parse(row.detail)).toMatchObject({ rule: 'tanstack_route', path_read: 'false' })
    })
  })

  it('FR11152 the route modules are entry points and are not unused; an unrouted module still is', () => {
    const entries = (tool(dataDir, 'find_entry_points', { limits: { max_rows: 200 } }).data.entries as Array<{ path: string; reason: string }>).filter((e) => e.reason === 'endpoint').map((e) => e.path)
    expect(entries.sort()).toEqual(['src/routes/__root.tsx', 'src/routes/_shell.settings.index.lazy.tsx', 'src/routes/_shell.settings.index.tsx', 'src/routes/_shell.settings.tsx', 'src/routes/_shell.tsx', 'src/routes/dynamic.tsx', 'src/routes/files.$.tsx', 'src/routes/index.tsx', 'src/routes/orders/$orderId.tsx'])
    const rows = tool(dataDir, 'find_unused', { limits: { max_rows: 200 } }).data.symbols as Array<{ name: string; path: string; group: string; by?: string }>
    expect(rows.map((r) => `${r.path} ${r.name} ${r.group}${r.by ? ` ${r.by}` : ''}`).sort()).toEqual([
      'src/Unrelated.tsx Orphan unused',
      'src/notaroute.tsx Route unused',
      'src/routes/__root.tsx Route reachable_only_by framework',
      'src/routes/_shell.settings.index.lazy.tsx Route reachable_only_by framework',
      'src/routes/_shell.settings.index.tsx Route reachable_only_by framework',
      'src/routes/_shell.settings.tsx Route reachable_only_by framework',
      'src/routes/_shell.tsx Route reachable_only_by framework',
      'src/routes/dynamic.tsx Route reachable_only_by framework',
      'src/routes/files.$.tsx Route reachable_only_by framework',
      'src/routes/index.tsx Route reachable_only_by framework',
      'src/routes/orders/$orderId.tsx Route reachable_only_by framework',
    ])
  })
})
