import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #860 and #861, FR9180 to FR9186, FR9190 and FR9191 (FR9192: the entries and the changelog line): an added or deleted Python or C# file patches the newest
// snapshot as a TypeScript or Go one does (#740). Each step indexes the edited tree from the warm data directory and from a cold one: the same id, the same
// normalized dump and the same row order prove the patch.
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
const fresh = (repo: string, env: Record<string, string>) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args], env).status).toBe(0)
  return d
}
const index = (d: string, repo: string, env: Record<string, string>) => {
  const r = cli(['--data-dir', d, 'index', repo], { ...DEBUG, ...env })
  expect(r.status, r.stderr).toBe(0)
  const reuse = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  return {
    id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!,
    patched: r.stderr.includes('"msg":"patching snapshot"') && !r.stderr.includes('"msg":"snapshot not patched; building it whole"'),
    why: /snapshot built whole: (.*)/.exec(r.stdout)?.[1],
    analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : -1,
  }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const order = (d: string, id: string, table: string) => {
  const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true })
  try { return db.prepare(`select ${table === 'symbol_fts' ? 'symbol_id' : 'id'} from ${table} order by rowid`).pluck().all() } finally { db.close() }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const remove = (repo: string, p: string) => fs.rmSync(path.join(repo, p))
const repoOf = (files: Record<string, string>, env: Record<string, string> = {}) => {
  const repo = tmpDir('pm-adddel860-')
  for (const [p, text] of Object.entries(files)) write(repo, p, text)
  const d = fresh(repo, env)
  index(d, repo, env)
  /** Edits the tree, indexes it warm and cold, and checks both seal the same snapshot; returns whether the warm index patched, and why not. */
  const step = (edit: () => void) => {
    edit()
    const warm = index(d, repo, env), cold = fresh(repo, env), clean = index(cold, repo, env)
    expect(warm.id).toBe(clean.id)
    expect(dump(d, warm.id)).toBe(dump(cold, clean.id))
    for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(d, warm.id, table), table).toEqual(order(cold, clean.id, table))
    return { patched: warm.patched, why: warm.why, analysed: warm.analysed }
  }
  return { repo, step }
}
const PATCHED = { patched: true, why: undefined }
// The steps never return to a tree already indexed: that one's snapshot is made current again, with nothing to patch.

describe('#860 an added or deleted Python file patches the snapshot', () => {
  it('FR9180 FR9181 FR9182 a module nothing imports, one that imports others, one others import (deleted and added back), and a package __init__.py are each patched', () => {
    const { repo, step } = repoOf({
      'pyproject.toml': '[project]\nname = "fx"\n',
      'app/__init__.py': '',
      'app/a.py': 'def a():\n    return 1\n',
      'app/c.py': 'from app.a import a\nfrom lib.m import g\n\n\ndef c():\n    return a() + g()\n',
      'app/z.py': 'class Z:\n    def run(self):\n        return 1\n',
      'lib/m.py': 'def g():\n    return 2\n',
    })
    const p = (r: { patched: boolean; why?: string }) => ({ patched: r.patched, why: r.why })
    // In the middle of the file order, imported by nothing: the only file analysed.
    const lone = step(() => write(repo, 'app/b.py', 'def b():\n    return 2\n'))
    expect([p(lone), lone.analysed]).toEqual([PATCHED, 1])
    // A file that imports and calls another, and subclasses a class of a third.
    expect(p(step(() => write(repo, 'app/d.py', 'from app.a import a\nfrom app.z import Z\n\n\nclass D(Z):\n    def run(self):\n        return a()\n')))).toEqual(PATCHED)
    // A file others import: its importers are analysed again, and their calls no longer resolve; then it comes back.
    expect(p(step(() => remove(repo, 'app/a.py')))).toEqual(PATCHED)
    expect(p(step(() => write(repo, 'app/a.py', 'def a():\n    return 3\n')))).toEqual(PATCHED)
    // A namespace package becomes a regular package and back (FR9182).
    expect(p(step(() => write(repo, 'lib/__init__.py', 'from lib.m import g\n')))).toEqual(PATCHED)
    expect(p(step(() => { remove(repo, 'lib/__init__.py'); write(repo, 'lib/m.py', 'def g():\n    return 4\n') }))).toEqual(PATCHED)
    // Two files deleted and one added in one index.
    expect(p(step(() => { remove(repo, 'app/b.py'); remove(repo, 'app/d.py'); write(repo, 'zz/last.py', 'X = 1\n') }))).toEqual(PATCHED)
  }, 900_000)

  it('FR9183 with Pyright off, whose calls the core binds by name, an added file builds whole and says why', () => {
    const env = { PROOFMESH_PYRIGHT: 'off' }
    const { repo, step } = repoOf({ 'app/a.py': 'def a():\n    return 1\n', 'app/c.py': 'from app.a import a\n\n\ndef c():\n    return a()\n' }, env)
    expect(step(() => write(repo, 'app/b.py', 'def b():\n    return 2\n')).why).toBe('python analyses app/b.py again')
  }, 300_000)
})

const project = (items = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup>${items}</ItemGroup></Project>`

describe('#860 an added or deleted C# file patches the snapshot', () => {
  it('FR9184 FR9185 FR9186 a file no other reads, a type in a namespace another file imports, a file another names (deleted and added back) and a file of a referenced project are each patched', () => {
    const { repo, step } = repoOf({
      'Lib/Lib.csproj': project(),
      'Lib/Calc.cs': 'namespace Lib;\npublic static class Calc { public static int Add(int a, int b) => a + b; }\n',
      'App/App.csproj': project('<ProjectReference Include="../Lib/Lib.csproj" />'),
      'App/A.cs': 'namespace Demo;\npublic class A { public int Run() => 1; }\n',
      'App/C.cs': 'namespace Demo;\npublic class C { public int Run() => new A().Run(); }\n',
      'App/U.cs': 'using Lib;\nnamespace Demo;\npublic class U { public int Run() => Calc.Add(1, 2); }\n',
    })
    const p = (r: { patched: boolean; why?: string }) => ({ patched: r.patched, why: r.why })
    // No other file reads it: the only file analysed.
    const lone = step(() => write(repo, 'App/B.cs', 'public static class B { public static int Run() => 2; }\n'))
    expect([p(lone), lone.analysed]).toEqual([PATCHED, 1])
    // A type in a namespace U imports, in the project App references: it and U are analysed (FR9185, #844's rule).
    const imported = step(() => write(repo, 'Lib/Probe.cs', 'namespace Lib;\npublic static class Probe { public static int Value => 1; }\n'))
    expect([p(imported), imported.analysed]).toEqual([PATCHED, 2])
    // A file another names: removing it analyses its project again, whose calls to it no longer resolve; then it comes back.
    expect(p(step(() => remove(repo, 'App/A.cs')))).toEqual(PATCHED)
    expect(p(step(() => write(repo, 'App/A.cs', 'namespace Demo;\npublic class A { public int Run() => 3; }\n')))).toEqual(PATCHED)
    // Removed with an edit of another file in the same index.
    expect(p(step(() => { remove(repo, 'App/B.cs'); write(repo, 'App/C.cs', 'namespace Demo;\npublic class C { public int Run() => new A().Run() + 1; }\n') }))).toEqual(PATCHED)
  }, 900_000)
})

describe('#861 a Python repository crossing 150 files', () => {
  it('FR9190 FR9191 indexing 150 modules and then 151 analyses only the new one and patches the snapshot', () => {
    const files: Record<string, string> = { 'pkg/__init__.py': '' }
    for (let k = 1; k < 150; k++) files[`pkg/m${String(k).padStart(3, '0')}.py`] = k === 1 ? 'def f1(x):\n    return x\n' : `from pkg.m${String(k - 1).padStart(3, '0')} import f${k - 1}\n\n\ndef f${k}(x):\n    return f${k - 1}(x) + 1\n`
    const { repo, step } = repoOf(files)
    const added = step(() => write(repo, 'pkg/m150.py', 'from pkg.m149 import f149\n\n\ndef f150(x):\n    return f149(x) + 1\n'))
    expect(added).toEqual({ ...PATCHED, analysed: 1 })
    // And back to 150, by deleting the module the new one imports: only the new one is analysed again.
    expect(step(() => remove(repo, 'pkg/m149.py'))).toEqual({ ...PATCHED, analysed: 1 })
  }, 900_000)
})
