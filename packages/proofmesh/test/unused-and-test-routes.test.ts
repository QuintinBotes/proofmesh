import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { snapshotFile } from '../src/meshstore/snapshot.js'
import { cli, indexedDataDir, tmpDir, tool } from './helpers.js'

const write = (repo: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t) } }

// FR7732: both behaviours here are traced and have a changelog line.
// #719: a test caller does not hide an unresolved call that names the symbol.
describe('FR7730 find_unused keeps a test-called symbol with an unresolved named call as possibly_used', () => {
  it('lists isNotFound (a spec calls it, a workspace import whose dist is not built names it) as possibly_used and a spec-only helper as reachable_only_by test', async () => {
    const repo = tmpDir('pm-unused-test-')
    write(repo, {
      'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}\n',
      'packages/errors/package.json': '{"name":"@lib/errors","main":"dist/index.js"}\n',
      'packages/errors/src/index.ts': "export * from './notFoundError';\n",
      'packages/errors/src/notFoundError.ts': 'export function isNotFound(e: unknown): boolean { return e instanceof Error; }\nexport function onlyTested(): number { return 1; }\n',
      'packages/errors/src/notFoundError.spec.ts': "import { isNotFound, onlyTested } from './notFoundError';\ntest('a', () => { isNotFound(1); onlyTested(); });\n",
      'packages/app/package.json': '{"name":"app","dependencies":{"@lib/errors":"workspace:^"}}\n',
      'packages/app/src/b.ts': "import { isNotFound } from '@lib/errors';\nexport const check = (e: unknown) => isNotFound(e);\n",
    })
    const { dataDir } = await indexedDataDir(repo)
    const rows = tool(dataDir, 'find_unused', { kinds: ['function'], path_prefix: 'packages/errors' }).data.symbols as Array<{ name: string; group: string; by?: string; sites?: number }>
    expect(rows.map((r) => [r.name, r.group, r.by ?? null, r.sites ?? null])).toEqual(expect.arrayContaining([['isNotFound', 'possibly_used', null, 1], ['onlyTested', 'reachable_only_by', 'test', null]]))
  }, 120000)
})

// #721: a route a test registers on its own app is not a link target in another repository.
describe('FR7731 workspace link does not resolve a client call to an endpoint another repository declares in test code', () => {
  it('does not link /boom (declared only in tests/test_main.py) and still links /orders', () => {
    const d = tmpDir(), a = tmpDir('pm-lnk-a-'), b = tmpDir('pm-lnk-b-')
    write(a, { 'app/__init__.py': '', 'app/client.py': 'import httpx\n\nclass DemoClient:\n    def __init__(self, base_url: str) -> None:\n        self._http = httpx.Client(base_url=base_url)\n\n    def ping(self) -> int:\n        return self._http.get("/boom").status_code\n\n    def orders(self) -> int:\n        return self._http.get("/orders").status_code\n' })
    write(b, {
      'app/__init__.py': '',
      'app/main.py': ['from fastapi import FastAPI', '', 'app = FastAPI()', '', '', '@app.get("/orders")', 'def orders():', '    return []', ''].join('\n'),
      'tests/test_main.py': 'from fastapi import FastAPI\n\n\ndef test_boom():\n    app = FastAPI()\n\n    @app.get("/boom")\n    def boom():\n        return 1\n',
    })
    let out = ''
    for (const args of [['init'], ['repo', 'add', a, '--name', 'lnka'], ['repo', 'add', b, '--name', 'lnkb'], ['index', a], ['index', b], ['workspace', 'add', 'lnkws', a, b], ['workspace', 'link', 'lnkws']]) {
      const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); out = r.stdout
    }
    const id = /^link file (link_\w+)/.exec(out)![1]!
    const db = new Database(path.join(d, 'links', `${id}.db`), { readonly: true })
    const c = Catalog.open(d)
    const names = new Map<string, string>()
    try {
      for (const m of db.prepare('select snapshot_id from member').all() as Array<{ snapshot_id: string }>) {
        const s = new Database(snapshotFile(c, c.snapshot(m.snapshot_id)!), { readonly: true })
        for (const r of s.prepare('select id, qualified_name from symbol').all() as Array<{ id: string; qualified_name: string }>) names.set(r.id, r.qualified_name)
        s.close()
      }
    } finally { c.close() }
    const links = (db.prepare("select source_symbol_id, target_symbol_id, resolution from link where rule = 'http_route'").all() as Array<{ source_symbol_id: string; target_symbol_id: string | null; resolution: string }>)
      .map((l) => [names.get(l.source_symbol_id), l.target_symbol_id ? names.get(l.target_symbol_id) : null, l.resolution] as const)
    db.close()
    const from = (m: string) => links.filter((l) => l[0]!.includes(m))
    expect(from('ping').every((l) => l[2] !== 'resolved' && l[1] === null)).toBe(true)
    expect(from('orders').map((l) => [l[1], l[2]])).toEqual([[expect.stringContaining('orders'), 'resolved']])
  }, 300000)
})
