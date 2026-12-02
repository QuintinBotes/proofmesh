import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { Catalog } from '../src/meshstore/catalog.js'
import { snapshotFile } from '../src/meshstore/snapshot.js'
import { cli, tmpDir } from './helpers.js'

// #757, #758, #759: what the Python adapter reads as an outbound HTTP call, written by hand from the issues' synthetic repositories.
const FILES: Record<string, Record<string, string>> = {
  billapi: { 'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.post("/api/partner/v2/orders/add")\ndef add():\n    return {}\n' },
  shopgw: { 'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/media/image/{image_id}")\ndef img(image_id: str):\n    return {}\n' },
  portalapp: {
    'app/client.py': `import httpx

class BillClient:
    def __init__(self, base: str):
        self._base = base
        self._http = httpx.AsyncClient()

    async def add_order(self):
        return await self._http.post(f"{self._base}/api/partner/v2/orders/add", json={})

    async def only_hosts(self):
        return await self._http.get(f"{self._base}/{self._base}")

    async def by_id(self, oid):
        return await self._http.get(f"/{oid}/orders")

    async def sent(self):
        return await self._http.request("POST", "https://example.invalid/api/partner/v2/orders/add")
`,
    'tests/test_errors.py': `import httpx

def test_error_translation():
    request = httpx.Request("POST", "https://example.invalid/api/partner/v2/orders/add")
    assert request.method == "POST"
`,
    'tests/test_mime.py': `def _patch_mime(mime):
    return mime

def test_mime():
    assert _patch_mime("image/png") == "image/png"

def test_provider(registry):
    registry.get_provider("image/png", "scan.png")

def test_client(client):
    client.get("/media/image/1")
`,
  },
}

describe('#757 #758 #759 the Python adapter reads a call that sends a request, and only that, as an outbound HTTP call', () => {
  const d = tmpDir(), dir: Record<string, string> = {}
  const run = (...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout }
  run('init')
  for (const [name, files] of Object.entries(FILES)) {
    dir[name] = tmpDir(`pm-pyg-${name}-`)
    for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir[name]!, p)), { recursive: true }); fs.writeFileSync(path.join(dir[name]!, p), text) }
    run('repo', 'add', dir[name]!, '--name', name)
    run('index', dir[name]!)
  }

  it('FR8140 FR8141 FR8142 FR8143 FR8144 FR8145 workspace link: a base-URL variable first segment is the host (#757), a constructed request sends nothing (#758), a media type is no route (#759), a client get still links', () => {
    run('workspace', 'add', 'ws', ...Object.values(dir))
    const out = run('workspace', 'link', 'ws')
    const id = /link file (link_\w+)/.exec(out)![1]!
    const db = new Database(path.join(d, 'links', `${id}.db`), { readonly: true, fileMustExist: true })
    const c = Catalog.open(d)
    try {
      const names = new Map(db.prepare('select repository_id, name from member').all().map((m) => { const r = m as { repository_id: string; name: string }; return [r.repository_id, r.name] }))
      const snaps = new Map([...names].map(([id2, name]) => [id2, new Database(snapshotFile(c, c.currentSnapshot(id2)!), { readonly: true })]))
      const sym = (repo: string | null, id2: string | null) => (repo && id2 ? (snaps.get(repo)!.prepare('select qualified_name from symbol where id = ?').get(id2) as { qualified_name: string }).qualified_name : null)
      const rows = (db.prepare("select source_repository_id as sr, source_symbol_id as ss, target_repository_id as tr, target_symbol_id as ts, confidence, resolution from link where type = 'calls_endpoint'").all() as Array<{ sr: string; ss: string; tr: string | null; ts: string | null; confidence: number; resolution: string }>)
        .map((r) => ({ from: sym(r.sr, r.ss), to: r.tr ? `${names.get(r.tr)} ${sym(r.tr, r.ts)}` : null, confidence: r.confidence, resolution: r.resolution }))
        .filter((r) => r.resolution !== 'unresolved').sort((a, b) => (a.from! < b.from! ? -1 : 1))
      // A call from test code links as a candidate, not a resolved link (#761).
      expect(rows).toEqual([
        { from: 'app/client:BillClient.add_order', to: 'billapi POST api/partner/v2/orders/add', confidence: 1, resolution: 'resolved' },
        { from: 'app/client:BillClient.sent', to: 'billapi POST api/partner/v2/orders/add', confidence: 1, resolution: 'resolved' },
        { from: 'tests/test_mime:test_client', to: null, confidence: 0.9, resolution: 'candidate' }, // its target is listed among the candidates
      ])
      const portal = [...names].find(([, n]) => n === 'portalapp')![0]
      expect((snaps.get(portal)!.prepare(`select s.qualified_name as src, t.qualified_name as dst from assertion a join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'dispatches_to' and a.origin = 'framework_adapter' order by src`).all())).toEqual([
        { src: 'app/client:BillClient.add_order', dst: 'POST api/partner/v2/orders/add' },
        { src: 'app/client:BillClient.by_id', dst: 'GET {param}/orders' },
        { src: 'app/client:BillClient.sent', dst: 'POST api/partner/v2/orders/add' },
        { src: 'tests/test_mime:test_client', dst: 'GET media/image/1' },
      ])
      for (const s of snaps.values()) s.close()
    } finally { db.close(); c.close() }
  }, 300000)
})
