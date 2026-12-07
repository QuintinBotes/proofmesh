import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { cli, indexedRepo, tmpDir } from './helpers.js'

// #625 FR11700 to FR11704: after its symbols are written, a one-file TypeScript patch counts module-cycle bindings, the summary's hubs and call
// sites, the uncited evidence and external symbols, and the row links of validation from the rows it changed, not by reading every edge,
// assertion or symbol; the snapshot it seals is the one a clean index of the same tree seals.
const FILES: Record<string, string> = {
  'src/core.ts': '/** Adds. */\nexport function add(a: number, b: number): number { return a + b }\nexport const point = { x: 1, y: 2 }\n',
  'src/leaf.ts': "import { add, point } from './core'\nexport function leaf(): number { return add(point.x, point.y) }\n",
  // Two Go modules, so module cycles are counted and the patch record holds their pairs.
  'tool/go.mod': 'module example.com/tool\n\ngo 1.22\n',
  'tool/main.go': 'package main\n\nfunc main() {\n\thelp()\n}\n\nfunc help() {}\n',
  'lib/go.mod': 'module example.com/lib\n\ngo 1.22\n',
  'lib/lib.go': 'package lib\n\nfunc Lib() int {\n\treturn 1\n}\n',
}
// The whole-snapshot forms these passes took before (#625): every module and its project for the cycle bindings, every resolved edge grouped
// for the hubs, every assertion for the call sites, every symbol and assertion for the evidence they cite, every external symbol, and every
// assertion's source and target for the row links.
const WHOLE = [/owner as materialized \(select s\.file_id as file_id, e\.src as project from edge e join symbol s/,
  /select dst, count\(\*\) as inbound from edge where/, /select count\(\*\) as n from assertion where type = 'calls'/,
  /select evidence_id from symbol where evidence_id in/, /from symbol s, json_each\(s\.detail, '\$\.overload_evidence_ids'\)/, /from symbol where detail like '%"doc"%'/,
  /from assertion where detail like '%overload_(declaration|use)%'/, /select evidence_id from navigation_declaration where/,
  /delete from external_symbol where not exists/, /from assertion a where \(a\.source_kind = 'symbol'/]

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

describe('#625 a one-file TypeScript patch counts cycles, hubs, uncited evidence and row links from the rows it changed', () => {
  it('FR11700 FR11701 FR11702 FR11703 an appended function patches without the whole-snapshot passes, to the snapshot a clean index seals', async () => {
    const { repo, dataDir, repoId } = await indexedRepo(FILES)
    fs.appendFileSync(path.join(repo, 'src/core.ts'), 'export function twice(n: number): number { return add(n, n) }\n')
    let result: Awaited<ReturnType<typeof indexRepository>> | undefined
    const sql = await statements(async () => { result = await indexRepository(dataDir, repoId) })
    expect(result!.patched).toBe(true)
    expect(sql.filter((s) => WHOLE.some((r) => r.test(s)))).toEqual([])
    // The scoped forms ran instead.
    expect(sql.some((s) => s.includes('from json_each(?) j cross join edge on edge.dst = j.value'))).toBe(true)
    expect(sql.some((s) => s.includes('insert or ignore into patch_links'))).toBe(true)
    expect(sql.some((s) => s.includes('(select src_file as f from bound union select dst_file from bound) b cross join symbol s'))).toBe(true)
    const cold = tmpDir('pm-625-tail-cold-')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', cold, ...args]).status).toBe(0)
    const clean = cli(['--data-dir', cold, 'index', repo])
    expect(clean.status, clean.stderr).toBe(0)
    const cleanId = /snapshot (snap_\w+) published/.exec(clean.stdout)![1]!
    expect(result!.snapshotId).toBe(cleanId)
    expect(dump(dataDir, result!.snapshotId)).toBe(dump(cold, cleanId))
    const side = (d: string) => JSON.parse(fs.readFileSync(path.join(d, 'cache', 'patch', `${cleanId}.json`), 'utf8')) as { cycle_pairs?: unknown[] }
    expect(side(cold).cycle_pairs).toBeDefined()
    expect(side(dataDir).cycle_pairs).toEqual(side(cold).cycle_pairs)
    const summary = (d: string, id: string) => { const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true }); try { return (db.prepare("select value from meta where key = 'summary'").get() as { value: string }).value } finally { db.close() } }
    expect(summary(dataDir, cleanId)).toBe(summary(cold, cleanId))
    const patched = JSON.parse(summary(dataDir, cleanId)) as { hubs: Array<{ name: string }>; call_sites: number }
    expect(patched.hubs.map((h) => h.name)).toContain('add')
    expect(patched.call_sites).toBeGreaterThan(0)
  }, 240000)

  it('FR11704 each requirement is traced and the changelog names the change', () => {
    const root = path.join(import.meta.dirname, '..', '..', '..')
    const traced = (JSON.parse(fs.readFileSync(path.join(root, 'policy', 'traceability.json'), 'utf8')) as { items: Record<string, string[]> }).items
    for (const fr of ['FR11700', 'FR11701', 'FR11702', 'FR11703', 'FR11704']) expect(traced[fr]).toContain('packages/proofmesh/test/patch-tail-625.test.ts')
    expect(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')).toMatch(/FR11700 to FR11704/)
  })
})
