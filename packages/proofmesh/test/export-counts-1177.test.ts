import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { openSnapshot } from '../src/meshstore/snapshot.js'
import { practiceSites, practiceSitesOf, starter } from '../src/query/practices.js'
import { cli, indexedDataDir, tmpDir } from './helpers.js'

const app = "import { Hono } from 'hono'\nconst app = new Hono()\napp.get('/u', async (c) => { await fetch('http://localhost/y'); return c.json(process.env.K) })\nexport default app\n"

describe('FR11490 FR11491 counts-only entities and utopia exports scan the graph once', () => {
  it('FR11490 one pass answers every starter practice as one call each does; FR11491 the counts-only export carries those counts', async () => {
    const repo = tmpDir('pm-counts-1177-')
    fs.mkdirSync(path.join(repo, 'src'))
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true }, include: ['src'] }))
    fs.writeFileSync(path.join(repo, 'src/app.ts'), app)
    const { dataDir, repoId, snapshotId } = await indexedDataDir(repo)
    const c = Catalog.open(dataDir)
    const db = openSnapshot(c, c.snapshot(snapshotId)!)
    try {
      const store = new EvidenceStore(dataDir), defs = starter()
      let scans = 0
      const counting = new Proxy(db, { get: (t, k) => { const v = (t as any)[k]; return k === 'prepare' ? (sql: string) => { if (sql.includes('group by a.id')) scans++; return t.prepare(sql) } : typeof v === 'function' ? v.bind(t) : v } })
      const many = practiceSitesOf(counting, store, defs, false)
      expect(scans).toBe(1)
      expect(many).toEqual(defs.map((d) => practiceSites(db, store, d, false)))
      const out = tmpDir('pm-counts-out-1177-')
      for (const f of ['entities', 'utopia']) expect(cli(['--data-dir', dataDir, 'export', repoId, '--out', path.join(out, f), '--format', f]).status).toBe(0)
      const text = fs.readFileSync(path.join(out, 'entities'), 'utf8')
      for (const [i, d] of defs.entries()) {
        const n = d.name.replaceAll('-', '_')
        expect(text).toContain(`"practice":"${n}_sites","value":${many[i]!.sites.length}`)
        expect(text).toContain(`"practice":"${n}_covered","value":${many[i]!.sites.filter((s) => s.coverage === 'covered').length}`)
      }
    } finally { db.close(); c.close() }
  }, 240000)
})
