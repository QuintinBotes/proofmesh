import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #625 (FR11185, FR11186): a patch that adds a symbol to one file and removes one from a later file moves only the rows between the two, once.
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
const order = (d: string, id: string) => [query(d, id, 'select id from symbol order by rowid'), query(d, id, 'select rowid, symbol_id from symbol_fts order by rowid')]
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#625 a patch moves each symbol row at most once', () => {
  it('FR11185 FR11186 a symbol added early and one removed later move only the rows between them, to the order a clean index writes', () => {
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
    // The new symbol takes rowid `a`: the rows from there to the removed one move up a place, and none behind it moves.
    const { a } = query<{ a: number }>(d, next.id, "select rowid a from symbol where name = 'addMe'")[0]!
    const between = r - a
    expect(between).toBeGreaterThan(3)
    expect(query<{ n: number }>(d, next.id, "select count(*) n from symbol where rowid >= ?", r)[0]!.n).toBeGreaterThan(2)
    // The rows behind the removed one end where they were; before, every row behind the new one moved up and then down again.
    expect(next.moved).toEqual([{ table: 'symbol', moved: between, inserted: 1 }, { table: 'symbol_fts', moved: between, inserted: 1 }])
    const clean = fresh(repo)
    expect(index(clean, repo).id).toBe(next.id)
    expect(order(d, next.id)).toEqual(order(clean, next.id))
    expect(dump(d, next.id)).toBe(dump(clean, next.id))
  }, 300000)
})
