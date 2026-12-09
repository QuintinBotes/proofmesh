import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { normalizedDump } from '../src/meshstore/snapshot.js'
import { cli, tmpDir } from './helpers.js'

// #1278: a clean index leaves free rowids after each file's symbols, so a patch that appends a symbol writes it there and moves no other
// symbol row; the rows keep a clean index's order, not its rowids. FR12210 to FR12213 are the trace; FR12214 lists them.
const fresh = (repo: string) => {
  const d = tmpDir('pm-1278-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(r.status, r.stderr).toBe(0)
  const line = (msg: string) => { const m = new RegExp(`"msg":"${msg}",([^\\n]*?)}`).exec(r.stderr); return m ? JSON.parse(`{${m[1]}}`) as Record<string, number> : undefined }
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), rows: line('patch changed rows'), moved: r.stderr.includes('"msg":"patch moved symbol rows"') }
}
const read = <T>(d: string, id: string, f: (db: Database.Database) => T) => { const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true }); try { return f(db) } finally { db.close() } }
const order = (d: string, id: string) => read(d, id, (db) => ['select id from symbol order by rowid', 'select symbol_id from symbol_fts order by rowid'].map((q) => db.prepare(q).pluck().all()))
const sameAsCold = (repo: string, d: string, id: string) => {
  const cold = fresh(repo), clean = index(cold, repo)
  expect(clean.id).toBe(id)
  expect(read(d, id, normalizedDump)).toBe(read(cold, clean.id, normalizedDump))
  expect(order(d, id)).toEqual(order(cold, clean.id))
}

describe('#1278 a patch that adds a symbol writes the rows it adds', () => {
  it('FR12210 FR12211 FR12212 an export appended to one file of 2,000 writes a few symbol rows, moves none, and seals what a cold index seals', () => {
    const repo = tmpDir('pm-1278-repo-'), N = 2000
    const files: Record<string, string> = {
      'package.json': '{"name":"synth","private":true,"type":"module"}\n',
      'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2022","moduleResolution":"bundler"},"include":["src"]}\n',
      'src/hub.ts': 'export function hub(x: number): number {\n  return x + 1\n}\n',
      ...Object.fromEntries(Array.from({ length: N }, (_, i) => [`src/m${i}.ts`, `import { hub } from './hub.js'\n\nexport function f${i}(x: number): number {\n  return hub(x) + ${i}\n}\n`])),
    }
    for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    const d = fresh(repo)
    const base = index(d, repo)
    // FR12210 a clean index leaves free rowids between one file's symbols and the next file's.
    const gaps = read(d, base.id, (db) => db.prepare("select count(*) from symbol s join symbol t on t.rowid = (select min(rowid) from symbol where rowid > s.rowid) where t.file_id <> s.file_id and t.rowid - s.rowid > 1").pluck().get() as number)
    expect(gaps).toBeGreaterThan(N / 2)
    // An early file, so the symbol rows of most of the snapshot are behind the new one.
    fs.appendFileSync(path.join(repo, 'src/m1.ts'), '\nexport const extra = 1\n')
    const warm = index(d, repo)
    expect(warm.patched).toBe(true)
    // FR12211 the new symbol takes a free rowid: no row moves, and the symbol rows written are the edited file's.
    expect(warm.moved).toBe(false)
    expect(warm.rows!.symbol).toBeGreaterThan(0)
    expect(warm.rows!.symbol).toBeLessThanOrEqual(5)
    expect(Object.values(warm.rows!).reduce((n, v) => n + v, 0)).toBeLessThan(100)
    // FR12212 the id, the dump and the order of the symbol and full-text rows are a cold index's.
    sameAsCold(repo, d, warm.id)
  }, 600_000)
})
