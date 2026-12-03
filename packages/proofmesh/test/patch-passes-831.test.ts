import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #831 FR8940 to FR8943: the passes a patch runs over the snapshot it copied (uncited evidence, module cycles) seal what a clean index
// of the same tree does, and `--timings` names each. Two Go modules patched by the syntax tier: an edit ties them into a cycle, the next
// unties it and deletes the function that called across, whose rows nothing cites any more.
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string, ...extra: string[]) => {
  const r = cli(['--data-dir', d, 'index', repo, ...extra], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"') && !r.stderr.includes('"msg":"snapshot not patched; building it whole"'), stdout: r.stdout }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const cycles = (d: string, id: string) => {
  const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true })
  try { return JSON.parse((db.prepare("select value from meta where key = 'module_cycles'").pluck().get() as string | undefined) ?? '[]') as Array<{ ecosystem: string; modules: string[] }> } finally { db.close() }
}
const gomod = (name: string, other: string) => `module example.com/${name}\n\ngo 1.22\n\nrequire example.com/${other} v0.0.0\n\nreplace example.com/${other} => ../${other}\n`
const B = 'package b\n\nfunc B() int {\n\treturn 1\n}\n'
const B_CYCLE = 'package b\n\nimport "example.com/a"\n\nfunc B() int {\n\treturn 1\n}\n\n// C calls back into a.\nfunc C() int {\n\treturn a.A()\n}\n'

describe('#831 a patch recomputes uncited evidence and module cycles as a clean index does', () => {
  it('FR8940 FR8941 FR8943 an edit that ties two Go modules into a cycle, then one that unties them and orphans the rows of a deleted function, each patch to the snapshot a clean index seals', () => {
    const repo = tmpDir('pm-831-')
    const files: Record<string, string> = { 'a/go.mod': gomod('a', 'b'), 'b/go.mod': gomod('b', 'a'), 'a/a.go': 'package a\n\nimport "example.com/b"\n\nfunc A() int {\n\treturn b.B()\n}\n', 'b/b.go': B }
    for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    const d = fresh(repo)
    expect(cycles(d, index(d, repo).id)).toEqual([])
    const step = (text: string) => {
      fs.writeFileSync(path.join(repo, 'b/b.go'), text)
      const warm = index(d, repo), cold = fresh(repo), clean = index(cold, repo)
      expect(warm.patched).toBe(true)
      expect(warm.id).toBe(clean.id)
      expect(dump(d, warm.id)).toBe(dump(cold, clean.id))
      expect(cycles(d, warm.id)).toEqual(cycles(cold, clean.id))
      return cycles(d, warm.id)
    }
    expect(step(B_CYCLE)).toMatchObject([{ ecosystem: 'go modules', modules: ['example.com/a', 'example.com/b'] }])
    expect(step(B.replace('return 1', 'return 2'))).toEqual([])
  }, 240000)

  it('FR8942 --timings names the uncited evidence and module cycle passes of a patch apart from the database indexes', () => {
    const repo = tmpDir('pm-831-')
    fs.mkdirSync(path.join(repo, 'a'))
    fs.writeFileSync(path.join(repo, 'a/go.mod'), 'module example.com/a\n\ngo 1.22\n')
    fs.writeFileSync(path.join(repo, 'a/a.go'), 'package a\n\nfunc A() int {\n\treturn 1\n}\n')
    const d = fresh(repo)
    const stages = (out: string) => (out.split('timings in milliseconds\n')[1] ?? '').split('\n').map((l) => l.trim().replace(/ \d+$/, ''))
    expect(stages(index(d, repo, '--timings').stdout)).toEqual(expect.arrayContaining(['write: database indexes', 'write: module cycles']))
    fs.writeFileSync(path.join(repo, 'a/a.go'), 'package a\n\nfunc A() int {\n\treturn 2\n}\n')
    const warm = index(d, repo, '--timings')
    expect(warm.patched).toBe(true)
    expect(stages(warm.stdout)).toEqual(expect.arrayContaining(['write: database indexes', 'write: uncited evidence', 'write: module cycles']))
  }, 240000)
})
