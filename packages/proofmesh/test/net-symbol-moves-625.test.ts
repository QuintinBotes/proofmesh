import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #625 (FR11185, FR11186): a patch moves each symbol row at most once. Since #1278 (FR12211) a removed symbol leaves its rowid free, and an
// added one moves only the rows of its own file behind it, into the free rowids a clean index leaves after each file's symbols.
const EARLY = 'packages/api/src/handler.ts', LATE = 'packages/format/src/currency.ts'
const DROPPED = '\nexport function dropMe(): number { return 1 }\n'
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(r.status, r.stderr).toBe(0)
  const moved = r.stderr.split('\n').filter((l) => l.includes('"msg":"patch moved symbol rows"')).map((l) => { const { table, moved, inserted } = JSON.parse(l) as { table: string; moved: number; inserted: number }; return { table, moved, inserted } })
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), moved }
}
const query = <T>(d: string, id: string, sql: string, ...args: unknown[]) => { const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true }); try { return db.prepare(sql).all(...args) as T[] } finally { db.close() } }
const order = (d: string, id: string) => [query(d, id, 'select id from symbol order by rowid'), query(d, id, 'select symbol_id from symbol_fts order by rowid')]
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#625 a patch moves each symbol row at most once', () => {
  it('FR11185 FR11186 FR12211 a symbol added to a file and one removed from a later file move only the added one\'s file\'s rows behind it, once, to a clean index\'s order', () => {
    const repo = tmpDir('pm-moves-')
    fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
    const d = fresh(repo)
    fs.appendFileSync(path.join(repo, LATE), DROPPED)
    const base = index(d, repo)
    const { r } = query<{ r: number }>(d, base.id, "select rowid r from symbol where name = 'dropMe'")[0]!
    fs.writeFileSync(path.join(repo, LATE), fs.readFileSync(path.join(repo, LATE), 'utf8').replace(DROPPED, ''))
    fs.appendFileSync(path.join(repo, EARLY), '\nexport function addMe(): number { return 2 }\n')
    const next = index(d, repo)
    expect(next.patched).toBe(true)
    // The new symbol goes after dispatch: the two properties the adapter lists after it move up into the free rowids behind the file, and
    // the removed one's rowid is left free. Before, every row from the new one to the removed one moved.
    const { a } = query<{ a: number }>(d, next.id, "select rowid a from symbol where name = 'addMe'")[0]!
    expect(a).toBeLessThan(r)
    expect(next.moved).toEqual([{ table: 'symbol', moved: 2, inserted: 0 }, { table: 'symbol_fts', moved: 2, inserted: 0 }])
    const same = (id: string) => {
      const clean = fresh(repo)
      expect(index(clean, repo).id).toBe(id)
      expect(order(d, id)).toEqual(order(clean, id))
      expect(dump(d, id)).toBe(dump(clean, id))
    }
    same(next.id)
    // Between two symbols of the file: the file's rows behind the new one (handlers, dispatch, addMe and the two properties) move up once.
    fs.writeFileSync(path.join(repo, EARLY), fs.readFileSync(path.join(repo, EARLY), 'utf8').replace('\nconst handlers', '\nexport function addMid(): number { return 3 }\n\nconst handlers'))
    const mid = index(d, repo)
    expect(mid.patched).toBe(true)
    expect(mid.moved).toEqual([{ table: 'symbol', moved: 5, inserted: 0 }, { table: 'symbol_fts', moved: 5, inserted: 0 }])
    same(mid.id)
  }, 300000)
})
