import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { cli, cpuMs, indexedRepo, tmpDir } from './helpers.js'
import { scanRepository, unitDependencies } from '../../../adapters/syntax/src/tests.js'

// #625 FR11560 to FR11563: a one-file Go patch finds the assertions sited in the rewritten file from that file's evidence, counts the module pairs
// and the unresolved assertions only of the assertions it wrote or removed, and samples the unresolved assertions by site, so none of these reads
// every assertion of the snapshot again; the snapshot it seals is the one a clean index of the same tree seals. FR11564: the syntax adapter's own
// dependency lookup. FR11560 to FR11564 are the trace; FR11565 lists them.
const gomod = (name: string, other: string) => `module example.com/${name}\n\ngo 1.22\n\nrequire example.com/${other} v0.0.0\n\nreplace example.com/${other} => ../${other}\n`
const FILES: Record<string, string> = {
  'a/go.mod': gomod('a', 'b'), 'b/go.mod': gomod('b', 'a'),
  'a/a.go': 'package a\n\nimport "example.com/b"\n\nfunc A() int {\n\treturn b.B() + missing()\n}\n',
  'b/b.go': 'package b\n\nfunc B() int {\n\treturn 1\n}\n',
  'b/c.go': 'package b\n\nfunc C() int {\n\treturn B() + gone()\n}\n',
}
// The whole-snapshot forms each pass took before (#625): every syntax assertion by site, every binding of a module pair, every unresolved assertion
// joined to its evidence, and every unresolved assertion counted.
const WHOLE = [/where adapter = 'syntax' and site_path in/, /from assertion a left join assertion_candidate c/, /group by a\.id order by f\.path, e\.start_byte/, /from assertion a where a.resolution = 'unresolved' group by/]

async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const seen = new Set<string>()
  const proto = Database.prototype as unknown as Record<'prepare' | 'exec', (this: Database.Database, sql: string) => unknown>
  const prepare = proto.prepare, exec = proto.exec
  proto.prepare = function (sql) { seen.add(sql.replace(/\s+/g, ' ')); return prepare.call(this, sql) }
  proto.exec = function (sql) { seen.add(sql.replace(/\s+/g, ' ')); return exec.call(this, sql) }
  try { await fn() } finally { proto.prepare = prepare; proto.exec = exec }
  return [...seen]
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#625 a one-file Go patch does no whole-snapshot pass for sited assertions, module cycles or the unresolved sample', () => {
  it('FR11560 FR11561 FR11562 FR11563 an appended function patches without the whole-snapshot forms, to the snapshot a clean index seals', async () => {
    const { repo, dataDir, repoId } = await indexedRepo(FILES)
    fs.appendFileSync(path.join(repo, 'b/b.go'), '\nfunc D() int {\n\treturn 4\n}\n')
    let result: Awaited<ReturnType<typeof indexRepository>> | undefined
    const sql = await statements(async () => { result = await indexRepository(dataDir, repoId) })
    expect(result!.patched).toBe(true)
    expect(sql.some((s) => s.includes('bound as materialized'))).toBe(true)
    expect(sql.filter((s) => WHOLE.some((r) => r.test(s)))).toEqual([])
    const cold = tmpDir('pm-625-cold-')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', cold, ...args]).status).toBe(0)
    const clean = cli(['--data-dir', cold, 'index', repo])
    expect(clean.status, clean.stderr).toBe(0)
    const cleanId = /snapshot (snap_\w+) published/.exec(clean.stdout)![1]!
    expect(result!.snapshotId).toBe(cleanId)
    expect(dump(dataDir, result!.snapshotId)).toBe(dump(cold, cleanId))
  }, 240000)

  it('FR11564 the syntax tier finds the files a file depends on from its own classes, not from every class of the repository', () => {
    // 12,000 Java files, each a class extending the one before: reading every class for each file is 144 million steps.
    const files = Array.from({ length: 12000 }, (_, i) => ({ path: `src/C${i}.java`, language: 'java' }))
    scanRepository(files, (p) => { const i = Number(/C(\d+)/.exec(p)![1]); return `class C${i}${i ? ` extends C${i - 1}` : ''} {}` })
    let deps: string[][] = []
    const ms = cpuMs(() => { deps = files.map((f) => unitDependencies(f.path, f.language)) })
    expect(deps[0]).toEqual([])
    expect(deps[5]).toEqual(['src/C3.java', 'src/C4.java'])
    expect(ms).toBeLessThan(1000)
  })
})
