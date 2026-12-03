import type Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { cli, evidenceSlice, ROOT, expectedFor, fixtureRepo, indexedDataDir, tmpDir, tool, withSnapshot } from './helpers.js'

const EXPECTED = expectedFor('ts-nextjs')
const byKey = <T>(key: (x: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)
const qn = (db: Database.Database, id: string) => (db.prepare('select qualified_name from symbol where id = ?').get(id) as { qualified_name: string }).qualified_name

describe('FR9600 to FR9607 Next.js route handlers and Pages API routes are endpoints on fixtures/ts-nextjs', () => {
  let dataDir: string
  beforeAll(async () => {
    ;({ dataDir } = await indexedDataDir(fixtureRepo('ts-nextjs')))
  }, 180000)
  const site = (db: Database.Database, assertionId: string) => {
    const evidenceId = (db.prepare('select evidence_id from assertion_evidence where assertion_id = ?').get(assertionId) as { evidence_id: string }).evidence_id
    return { line: (db.prepare('select start_line from evidence where id = ?').get(evidenceId) as { start_line: number }).start_line, site_text: evidenceSlice(dataDir, db, evidenceId) }
  }
  type Row = { id: string; source_id: string; target_id: string | null; resolution: string; reason: string | null; origin: string; detail: string }
  const exposes = (db: Database.Database) => db.prepare("select id, source_id, target_id, resolution, reason, origin, detail from assertion where type = 'exposes'").all() as Row[]

  it('FR9600 FR9601 FR9602 FR9608 the exported verbs of app/**/route.ts and the default export of pages/api/** are endpoint symbols named by verb and path: [id] is {id}, catch-alls {*slug} and {*slug?}, a (group) dropped, ANY for a pages handler; a route.ts outside a package that depends on next is none', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select s.qualified_name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind = 'endpoint' and s.id in (select source_id from assertion where type = 'exposes') order by s.qualified_name").all()
      expect(rows).toEqual(EXPECTED.endpoints)
    })
  })

  it('FR9603 each endpoint exposes its function, constant, aliased export or default-exported function, rule nextjs_route, at the export; a helper export is no endpoint', () => {
    withSnapshot(dataDir, (db) => {
      const rows = exposes(db).filter((r) => r.resolution === 'resolved')
      expect(new Set(rows.map((r) => r.origin))).toEqual(new Set(['framework_adapter']))
      const order = byKey((r: { from: string }) => r.from)
      expect(rows.map((r) => ({ from: qn(db, r.source_id), to: qn(db, r.target_id!), rule: JSON.parse(r.detail).rule, ...site(db, r.id) })).sort(order)).toEqual(EXPECTED.exposes)
    })
  })

  it('FR9604 a route.ts beside a page file, or under a private folder, is no endpoint and the unresolved exposes states why', () => {
    withSnapshot(dataDir, (db) => {
      const rows = exposes(db).filter((r) => r.resolution !== 'resolved')
      const order = byKey((r: { from: string }) => r.from)
      expect(rows.map((r) => ({ from: qn(db, r.source_id), reason: r.reason, rule: JSON.parse(r.detail).rule, why: JSON.parse(r.detail).why, line: site(db, r.id).line })).sort(order)).toEqual(EXPECTED.exposes_unresolved)
    })
  })

  it('FR9605 a fetch of /api/orders/${id} in a component of the same repository resolves through http_route to the GET handler at confidence 0.9 (the client {param} against the route {id}, matched by position as in FR254), and find_entry_points lists the handlers', () => {
    withSnapshot(dataDir, (db) => {
      const rows = db.prepare("select a.source_id, a.target_id, a.detail from assertion a where a.type = 'dispatches_to' and a.origin = 'contract_match' and a.resolution = 'resolved'").all() as Array<{ source_id: string; target_id: string; detail: string }>
      expect(rows.map((r) => ({ from: qn(db, r.source_id), to: qn(db, r.target_id), endpoint: JSON.parse(r.detail).endpoint, confidence: JSON.parse(r.detail).confidence, rule: JSON.parse(r.detail).rule }))).toEqual(EXPECTED.client)
    })
    const entries = (tool(dataDir, 'find_entry_points', { limits: { max_rows: 200 } }).data.entries as Array<{ name?: string; path: string }>).map((e) => e.path)
    for (const handler of ['app/api/orders/[id]/route.ts', 'app/(shop)/api/cart/route.ts', 'pages/api/health.ts']) expect(entries).toContain(handler)
  })
})

describe('FR9607 a page file added or removed beside a route file changes its endpoints, from a warm cache as from a cold index', () => {
  const index = (d: string, repo: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]! }
  const fresh = (repo: string) => { const d = tmpDir(); for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
  const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
  const endpoints = (d: string) => withSnapshot(d, (db) => (db.prepare("select qualified_name from symbol where kind = 'endpoint' and qualified_name like '%orders/{id}' order by 1").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name))
  it('FR9607 adding app/api/orders/[id]/page.tsx removes DELETE and GET api/orders/{id}, removing it brings them back', () => {
    const repo = tmpDir('pm-next-'), page = path.join(repo, 'app', 'api', 'orders', '[id]', 'page.tsx')
    fs.cpSync(fixtureRepo('ts-nextjs'), repo, { recursive: true })
    const d = fresh(repo)
    index(d, repo)
    expect(endpoints(d)).toEqual(['DELETE api/orders/{id}', 'GET api/orders/{id}'])
    fs.writeFileSync(page, 'export default function Page() {\n  return null\n}\n')
    const warm = dump(d, index(d, repo))
    expect(endpoints(d)).toEqual([])
    const cold = fresh(repo)
    expect(warm).toBe(dump(cold, index(cold, repo)))
    fs.rmSync(page)
    index(d, repo)
    expect(endpoints(d)).toEqual(['DELETE api/orders/{id}', 'GET api/orders/{id}'])
  }, 300000)
})

describe('FR9621 only a file under pages/api/ is an API route', () => {
  it('FR9621 FR9622 pages/api.ts, a React page at /api, yields no endpoint, and the TypeScript adapter is at least 0.2.31', () => {
    const repo = tmpDir('pm-next-')
    fs.mkdirSync(path.join(repo, 'pages'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), '{ "name": "web", "private": true, "dependencies": { "next": "14.2.0", "react": "18.3.1" } }')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "jsx": "preserve" }, "include": ["pages"] }')
    fs.writeFileSync(path.join(repo, 'pages', 'api.ts'), 'export default function Api() {\n  return null\n}\n')
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
    withSnapshot(d, (db) => expect(db.prepare("select qualified_name from symbol where kind = 'endpoint'").all()).toEqual([]))
    const version = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'typescript', 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(version[0]! * 1e6 + version[1]! * 1e3 + version[2]!).toBeGreaterThanOrEqual(2031)
  }, 180000)
})

describe('FR9623 a src/ directory at the package root is the Next.js layout too', () => {
  it('FR9623 src/app/**/route.ts and src/pages/api/** beside a root package.json are endpoints', () => {
    const repo = tmpDir('pm-next-')
    for (const dir of ['src/app/api/x', 'src/pages/api']) fs.mkdirSync(path.join(repo, dir), { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), '{ "name": "web", "private": true, "dependencies": { "next": "14.2.0", "react": "18.3.1" } }')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "jsx": "preserve" }, "include": ["src"] }')
    fs.writeFileSync(path.join(repo, 'src/app/api/x/route.ts'), 'export function GET() {\n  return new Response("x")\n}\n')
    fs.writeFileSync(path.join(repo, 'src/pages/api/health.ts'), 'export default function handler() {\n  return null\n}\n')
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
    withSnapshot(d, (db) => expect((db.prepare("select qualified_name from symbol where kind = 'endpoint' order by 1").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name.split(':').pop())).toEqual(['ANY api/health', 'GET api/x']))
  }, 180000)
})

describe('FR9609 each requirement of #876 is traced and specified', () => {
  it('FR9609 FR9600 to FR9608 each have a traceability entry naming a test and a MUST line in the specification', () => {
    const items = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')).items as Record<string, string[]>
    const spec = fs.readFileSync(path.join(ROOT, 'specs', '001-proofmesh-foundation', 'spec.md'), 'utf8')
    for (let n = 9600; n <= 9609; n++) {
      expect(items[`FR${n}`]?.length, `FR${n}`).toBeGreaterThan(0)
      expect(spec, `FR${n}`).toMatch(new RegExp(`^- FR${n}: MUST `, 'm'))
    }
  })
})
