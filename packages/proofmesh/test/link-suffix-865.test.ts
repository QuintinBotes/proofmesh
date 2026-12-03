// #865, FR9240 to FR9243 (FR9244: the entries and the changelog line): the http_route rule matches a suffix only from a literal that matches, and a URL with a host only to its whole route.
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { snapshotFile } from '../src/meshstore/snapshot.js'
import { RULES, routeScore } from '../src/links/index.js'
import { cli, tmpDir } from './helpers.js'

const ok = (...args: string[]) => { const r = cli(args); expect(r.status, r.stderr).toBe(0); return r.stdout }
const TSCONFIG = '{"compilerOptions":{"target":"ES2022","module":"ESNext","strict":true,"noEmit":true,"lib":["ES2022","DOM"]},"include":["src/**/*.ts"]}'
const repos: Record<string, Record<string, string>> = {
  chatsvc: { 'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.post("/api/v1/assist/chats/{chat_id}/reply")\ndef reply(chat_id: str): return {}\n\n@app.delete("/api/v1/assist/session/{session_id}")\ndef end(session_id: str): return {}\n' },
  deskapp: { 'app/client.py': 'import httpx\n\nclass Desk:\n    def __init__(self, base: str):\n        self._http = httpx.AsyncClient(base_url=base)\n\n    async def note(self):\n        return await self._http.post("/notes/reply", json={})\n\n    async def chat(self, chat_id: str):\n        return await self._http.post(f"/chats/{chat_id}/reply", json={})\n\n    async def driver(self, sid: str):\n        return await self._http.delete(f"http://localhost:9000/session/{sid}")\n\n    async def full(self, sid: str):\n        return await self._http.delete(f"http://chatsvc.local/api/v1/assist/session/{sid}")\n' },
  toolsapp: {
    'src/driver.ts': "export function driver() {\n  const endpoint = 'http://localhost:9000'\n  return {\n    close: (id: string) => { const path = `/session/${id}`; return fetch(endpoint + path, { method: 'DELETE' }) },\n    full: (id: string) => fetch(`http://chatsvc.local/api/v1/assist/session/${id}`, { method: 'DELETE' }),\n  }\n}\n",
    'tsconfig.json': TSCONFIG,
  },
}

/** The http_route links of the workspace: source qualified name, resolution and the targets' qualified names. */
function routes(d: string, name: string) {
  const c = Catalog.open(d)
  try {
    const db = new Database(path.join(d, 'links', `${c.latestLinkFile(name)!.id}.db`), { readonly: true })
    const names = new Map<string, string>()
    for (const m of db.prepare('select snapshot_id from member').all() as Array<{ snapshot_id: string }>) {
      const sdb = new Database(snapshotFile(c, c.snapshot(m.snapshot_id)!), { readonly: true })
      for (const r of sdb.prepare('select id, qualified_name from symbol').all() as Array<{ id: string; qualified_name: string }>) names.set(r.id, r.qualified_name)
      sdb.close()
    }
    const rows = db.prepare("select source_symbol_id as s, target_symbol_id as t, resolution as r, id from link where rule = 'http_route'").all() as Array<{ s: string; t: string | null; r: string; id: string }>
    const out = rows.map((x) => [names.get(x.s), x.r, x.t ? [names.get(x.t)] : (db.prepare('select target_symbol_id as t from link_candidate where link_id = ?').all(x.id) as Array<{ t: string }>).map((y) => names.get(y.t)).sort()] as const)
    db.close()
    return out.sort((a, b) => (a[0]! < b[0]! ? -1 : 1))
  } finally { c.close() }
}

describe('FR9240 FR9241 FR9242 a suffix match needs its first literal on a literal, and a URL with a host matches only the whole route (#865)', () => {
  it('FR9240 routeScore: a suffix whose first client literal falls on a server parameter is no match; a suffix starting on a literal still scores 0.6', () => {
    for (const [client, server, score] of [
      ['POST notes/reply', 'POST api/v1/assist/chats/{chat_id}/reply', 0],
      ['POST a/b/reply', 'POST api/{x}/{y}/reply', 0],
      ['POST chats/{id}/reply', 'POST api/v1/assist/chats/{chat_id}/reply', 0.6],
      ['POST chats/c1/reply', 'POST api/v1/assist/chats/{chat_id}/reply', 0.6],
      ['POST notes/reply', 'POST {chat_id}/reply', 0.9],
    ] as const) expect([client, server, routeScore(client, server)]).toEqual([client, server, score])
  })

  it('FR9241 FR9242 links: notes/reply and a localhost session URL link nothing; chats/{id}/reply and a host URL with the whole route still resolve', () => {
    const d = tmpDir(), dirs: string[] = []
    ok('--data-dir', d, 'init')
    for (const [name, files] of Object.entries(repos)) {
      const dir = tmpDir(`pm-865-${name}-`)
      for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text) }
      ok('--data-dir', d, 'repo', 'add', dir, '--name', name)
      ok('--data-dir', d, 'index', dir)
      dirs.push(dir)
    }
    ok('--data-dir', d, 'workspace', 'add', 'ws', ...dirs)
    ok('--data-dir', d, 'workspace', 'link', 'ws')
    expect(routes(d, 'ws')).toEqual([
      ['app/client:Desk.chat', 'resolved', ['POST api/v1/assist/chats/{chat_id}/reply']],
      ['app/client:Desk.driver', 'unresolved', []],
      ['app/client:Desk.full', 'resolved', ['DELETE api/v1/assist/session/{session_id}']],
      ['app/client:Desk.note', 'unresolved', []],
      ['src/driver:driver', 'unresolved', []],
      ['src/driver:driver', 'resolved', ['DELETE api/v1/assist/session/{session_id}']],
    ])
  }, 300000)

  it('FR9243 the http_route rule is version 7, so a link file sealed under version 6 is sealed again', () => {
    expect(RULES.http_route).toBe('7')
  })
})
