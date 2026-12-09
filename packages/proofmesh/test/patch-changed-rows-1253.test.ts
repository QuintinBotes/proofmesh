import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { normalizedDump } from '../src/meshstore/snapshot.js'
import { cli, tmpDir } from './helpers.js'

// #1253: a patch's write stages scale with the facts that changed, not with the snapshot. A relationship the copy holds as it is stays
// unwritten, one that only cites a re-analysed file's new evidence has its citations replaced, and module cycles are counted again only
// for the modules a patch touched. FR12190 to FR12193 are the trace; FR12194 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const fresh = (repo: string) => {
  const d = tmpDir('pm-1253-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string, env: Record<string, string> = {}) => {
  const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug', ...env })
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const line = (msg: string) => { const m = new RegExp(`"msg":"${msg}",([^\\n]*?)}`).exec(r.stderr); return m ? JSON.parse(`{${m[1]}}`) as Record<string, number> : undefined }
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), left: line('patch left relationships as they were'), rows: line('patch changed rows') }
}
// Read in process: a 2,000-file snapshot's dump is more than a child's output buffer holds.
const dump = (d: string, id: string) => { const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true }); try { return normalizedDump(db) } finally { db.close() } }
const sameAsCold = (repo: string, d: string, id: string) => {
  const cold = fresh(repo), clean = index(cold, repo)
  expect(clean.id).toBe(id)
  expect(dump(d, id)).toBe(dump(cold, clean.id))
}
const write = (repo: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
}

describe('#1253 a patch writes the rows that changed', () => {
  it('FR12190 FR12191 a one-file edit of a file 2,000 others import and call writes rows in proportion to the edit, and seals what a cold index seals', () => {
    const repo = tmpDir('pm-1253-hub-'), N = 2000
    write(repo, {
      'package.json': '{"name":"synth","private":true,"type":"module"}\n',
      'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2022","moduleResolution":"bundler"},"include":["src"]}\n',
      'src/hub.ts': 'export function hub(x: number): number {\n  return x + 1\n}\n',
      ...Object.fromEntries(Array.from({ length: N }, (_, i) => [`src/m${i}.ts`, `import { hub } from './hub.js'\n\nexport function f${i}(x: number): number {\n  return hub(x) + ${i}\n}\n`])),
    })
    const d = fresh(repo)
    expect(index(d, repo, WARM).patched).toBe(false)
    // The edit keeps every symbol where it was: each of the 2,000 imports and calls of the hub is the copy's row, citing the copy's evidence.
    write(repo, { 'src/hub.ts': 'export function hub(x: number): number {\n  return x + 2\n}\n' })
    const warm = index(d, repo, WARM)
    expect(warm.patched).toBe(true)
    // FR12190 the importers' rows are left; only the hub's own, whose bytes changed, cite its new evidence.
    expect(warm.left!.left).toBeGreaterThanOrEqual(2 * N)
    expect(warm.left!.written! + warm.left!.cited_again!).toBeLessThanOrEqual(5)
    // FR12191 the rows the patch wrote or removed, every table counted, are a few dozen of a snapshot of tens of thousands.
    const changed = Object.values(warm.rows!).reduce((n, v) => n + v, 0)
    expect(changed).toBeGreaterThan(0)
    expect(changed).toBeLessThan(100)
    sameAsCold(repo, d, warm.id)
  }, 600_000)

  it('FR12192 a patch that removes the lowest binding of a module pair, or adds a file to a module, counts again only the modules it touched, and seals the cycles a cold index seals', async () => {
    const gomod = (name: string, other: string) => `module example.com/${name}\n\ngo 1.22\n\nrequire example.com/${other} v0.0.0\n\nreplace example.com/${other} => ../${other}\n`
    const repo = tmpDir('pm-1253-go-')
    write(repo, {
      'a/go.mod': gomod('a', 'b'), 'b/go.mod': gomod('b', 'a'),
      'a/a.go': 'package a\n\nimport "example.com/b"\n\nfunc A1() int {\n\treturn b.B()\n}\n\nfunc A2() int {\n\treturn b.B()\n}\n',
      'b/b.go': 'package b\n\nfunc B() int {\n\treturn 1\n}\n',
    })
    const d = tmpDir('pm-1253-go-data-')
    initDataDir(d)
    const catalog = Catalog.open(d), repoId = catalog.addRepository(repo).id
    catalog.close()
    await indexRepository(d, repoId)
    const cycles = (id: string) => {
      const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true })
      try { return JSON.parse((db.prepare("select value from meta where key = 'module_cycles'").pluck().get() as string | undefined) ?? '[]') as Array<{ modules: string[] }> } finally { db.close() }
    }
    // Every syntax-tier binding of the snapshot, read whole: what a patch did before it counted by module.
    const whole = /from assertion a left join assertion_candidate/
    const step = async (files: Record<string, string>) => {
      write(repo, files)
      const seen: string[] = [], proto = Database.prototype as unknown as { prepare: (this: Database.Database, sql: string) => unknown }, prepare = proto.prepare
      proto.prepare = function (sql) { seen.push(sql.replace(/\s+/g, ' ')); return prepare.call(this, sql) }
      let r: Awaited<ReturnType<typeof indexRepository>>
      try { r = await indexRepository(d, repoId) } finally { proto.prepare = prepare }
      expect(r.patched).toBe(true)
      expect(seen.filter((s) => whole.test(s))).toEqual([])
      const cold = fresh(repo), clean = index(cold, repo)
      expect(clean.id).toBe(r.snapshotId)
      expect(dump(d, r.snapshotId)).toBe(dump(cold, clean.id))
      return cycles(r.snapshotId)
    }
    // A1 goes: its call was one of a's two bindings of b, and A2's moves with it, so the lowest is taken away and a's pairs are counted again.
    expect(await step({ 'a/a.go': 'package a\n\nimport "example.com/b"\n\nfunc A2() int {\n\treturn b.B()\n}\n' })).toEqual([])
    // An added file brings its module's symbol and its project's `contains` edge; it binds a back to b, a cycle.
    expect(await step({ 'b/c.go': 'package b\n\nimport "example.com/a"\n\nfunc C() int {\n\treturn a.A2()\n}\n' })).toMatchObject([{ modules: ['example.com/a', 'example.com/b'] }])
  }, 600_000)
})
