import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { cli, indexedRepo, tmpDir } from './helpers.js'

// #625 FR11660 to FR11665: a one-file TypeScript patch moves the symbol and full-text rows after an appended function by reading only the
// rows from that place on and writing each once, finds full-text rows by rowid, clears the environment-variable rows without reading every
// symbol, edge or full-text row, and writes the re-analysed file's navigation declarations without reading every use; the snapshot it seals
// is the one a clean index of the same tree seals, and its patch record holds the relationship digests a clean index's holds.
const FILES: Record<string, string> = {
  'src/core.ts': 'export function add(a: number, b: number): number { return a + b }\nexport const point = { x: 1, y: 2 }\n',
  'src/env.ts': "export const mode = process.env.APP_MODE ?? 'dev'\n",
  'src/leaf.ts': "import { add, point } from './core'\nexport function leaf(): number { return add(point.x, point.y) }\n",
  // A by-site Go file, so the patch record holds relationship digests.
  'tool/go.mod': 'module example.com/tool\n\ngo 1.22\n',
  'tool/main.go': 'package main\n\nfunc main() {\n\thelp()\n}\n\nfunc help() {}\n',
}
// The whole-snapshot forms the patch took before (#625): every symbol and full-text rowid read and every moved row written twice to move the
// rows after an insertion, every symbol and full-text row read for the environment variables, every full-text row read by symbol id, and
// every navigation use read for the declarations.
const WHOLE = [/select rowid from symbol(_fts)? order by rowid/, /set rowid = -\(rowid/, /from symbol where kind = 'env_var'/,
  /from symbol_fts where symbol_id in \(select/, /from navigation_use order by/]

async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const seen = new Set<string>()
  const proto = Database.prototype as unknown as Record<'prepare' | 'exec', (this: Database.Database, sql: string) => unknown>
  const prepare = proto.prepare, exec = proto.exec
  proto.prepare = function (sql) { seen.add(sql.replace(/\s+/g, ' ')); return prepare.call(this, sql) }
  proto.exec = function (sql) { for (const s of sql.split(/;\s*(?=\w)/)) seen.add(s.replace(/\s+/g, ' ')); return exec.call(this, sql) }
  try { await fn() } finally { proto.prepare = prepare; proto.exec = exec }
  return [...seen]
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#625 a one-file TypeScript patch writes its symbols without reading every symbol, full-text row, edge or navigation use', () => {
  it('FR11660 FR11661 FR11662 FR11663 FR11664 an appended function patches without them, to the snapshot a clean index seals', async () => {
    const { repo, dataDir, repoId } = await indexedRepo(FILES)
    fs.appendFileSync(path.join(repo, 'src/core.ts'), 'export function twice(n: number): number { return add(n, n) }\n')
    // A file that reads a variable is edited too, so the environment-variable rows are cleared and written again (#1293 leaves them otherwise).
    fs.appendFileSync(path.join(repo, 'src/env.ts'), 'export const loud = mode.toUpperCase()\n')
    let result: Awaited<ReturnType<typeof indexRepository>> | undefined
    const sql = await statements(async () => { result = await indexRepository(dataDir, repoId) })
    expect(result!.patched).toBe(true)
    expect(sql.filter((s) => WHOLE.some((r) => r.test(s)))).toEqual([])
    // The appended function took a free rowid after core.ts's rows, so no row moved (#1278, FR12211); the environment-variable rows were
    // cleared to be written again.
    expect(sql.some((s) => s.startsWith('create temp table patch_moved'))).toBe(false)
    expect(sql.some((s) => s.includes("delete from evidence where extractor = 'env-vars'"))).toBe(true)
    const cold = tmpDir('pm-625-symbols-cold-')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', cold, ...args]).status).toBe(0)
    const clean = cli(['--data-dir', cold, 'index', repo])
    expect(clean.status, clean.stderr).toBe(0)
    const cleanId = /snapshot (snap_\w+) published/.exec(clean.stdout)![1]!
    expect(result!.snapshotId).toBe(cleanId)
    const text = dump(dataDir, result!.snapshotId)
    expect(text).toBe(dump(cold, cleanId))
    expect(text).toMatch(/"kind":"env_var","name":"APP_MODE"/)
    expect(text).toMatch(/"name":"twice"/)
    const digests = (d: string) => (JSON.parse(fs.readFileSync(path.join(d, 'cache', 'patch', `${cleanId}.json`), 'utf8')) as { relationships: Record<string, string> }).relationships
    expect(Object.keys(digests(cold))).toEqual(expect.arrayContaining(['\ntypescript', 'tool/main.go']))
    expect(digests(dataDir)).toEqual(digests(cold))
  }, 240000)

  it('FR11665 each requirement is traced and the changelog names the change', () => {
    const root = path.join(import.meta.dirname, '..', '..', '..')
    const traced = (JSON.parse(fs.readFileSync(path.join(root, 'policy', 'traceability.json'), 'utf8')) as { items: Record<string, string[]> }).items
    for (const fr of ['FR11660', 'FR11661', 'FR11662', 'FR11663', 'FR11664', 'FR11665']) expect(traced[fr]).toEqual(['packages/proofmesh/test/patch-symbols-625.test.ts'])
    expect(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')).toMatch(/FR11660 to FR11665/)
  })
})
