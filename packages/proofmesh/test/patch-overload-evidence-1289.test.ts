import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import { normalizedDump } from '../src/meshstore/snapshot.js'
import { cli, tmpDir } from './helpers.js'

// #1289: an edit moves the evidence ids of a file's call sites. A patch that writes a call assertion again wrote the evidence its
// citations name, but not the overload use its detail names, so the warm dump lacked a row a cold index has under the same snapshot id.
// FR12280 and FR12281 are the trace; FR12282 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const fresh = (repo: string) => {
  const d = tmpDir('pm-1289-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string, env: Record<string, string> = {}) => {
  const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug', ...env })
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"') }
}
const db = <T>(d: string, id: string, use: (db: Database.Database) => T): T => { const h = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true }); try { return use(h) } finally { h.close() } }
const write = (repo: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
}
const repoWith = () => {
  const repo = tmpDir('pm-1289-repo-')
  write(repo, {
    'package.json': '{ "name": "acme-widgets", "version": "1.0.0", "private": true }\n',
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler" }, "include": ["src"] }\n',
    'src/widget.ts': 'export function makeWidget(name: string): string;\nexport function makeWidget(size: number): number;\nexport function makeWidget(value: string | number): string | number { return value; }\n',
    'src/gadget.ts': "import { makeWidget } from './widget';\nexport const gadgetName = makeWidget('gadget');\n",
    'src/filler1.ts': 'export function filler1(): number { return 1; }\n',
    'src/filler2.ts': 'export function filler2(): number { return 2; }\n',
    'src/filler3.ts': 'export function filler3(): number { return 3; }\n',
  })
  return repo
}

describe('#1289 a patch keeps the evidence an assertion detail names', () => {
  for (const [label, env] of [['cold process', {}], ['warm adapter', WARM]] as const) {
    it(`FR12280 FR12281 FR12282 ${label}: an edit to a file calling an overloaded function patches to the snapshot and normalized dump of a cold index`, () => {
      const repo = repoWith(), d = fresh(repo)
      index(d, repo, env)
      fs.appendFileSync(path.join(repo, 'src/gadget.ts'), 'export function probe(): number { return 1; }\n')
      const patch = index(d, repo, env)
      expect(patch.patched).toBe(true)
      // FR12280 every overload use and declaration an assertion names is an evidence row of the snapshot.
      const dangling = db(d, patch.id, (h) => h.prepare("select a.id from assertion a, json_each(json_array(json_extract(a.detail, '$.overload_use'), json_extract(a.detail, '$.overload_declaration'))) j where a.detail like '%overload_%' and j.value is not null and j.value not in (select id from evidence)").all())
      expect(dangling).toEqual([])
      // FR12281 the patch seals what a cold index of the same tree seals.
      const cold = fresh(repo), clean = index(cold, repo)
      expect(patch.id).toBe(clean.id)
      expect(db(d, patch.id, normalizedDump)).toBe(db(cold, clean.id, normalizedDump))
    }, 300_000)
  }
})
