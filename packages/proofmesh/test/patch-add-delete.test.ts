import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #740 FR7975 (the entries and the changelog line): an index after a file is added or deleted patches the newest snapshot when the
// patching adapter (TypeScript, or the syntax tier for Go) analysed it, and builds whole otherwise. Each step indexes the edited tree
// from the warm data directory and from a cold one: the same id, the same normalized dump, and the same row order prove the patch.
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], DEBUG)
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"') && !r.stderr.includes('"msg":"snapshot not patched; building it whole"'), why: /snapshot built whole: (.*)/.exec(r.stdout)?.[1] }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** The ids of a table in row order, which a query that names no order reads them in. */
const order = (d: string, id: string, table: string) => {
  const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true })
  try { return db.prepare(`select ${table === 'symbol_fts' ? 'symbol_id' : 'id'} from ${table} order by rowid`).pluck().all() } finally { db.close() }
}
const write = (repo: string, p: string, text: string | Buffer) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const remove = (repo: string, p: string) => fs.rmSync(path.join(repo, p))
/** Edits the tree, indexes it warm and cold, and checks both seal the same snapshot; returns whether the warm index patched, and why not. */
const step = (repo: string, d: string, edit: () => void) => {
  edit()
  const warm = index(d, repo), cold = fresh(repo), clean = index(cold, repo)
  expect(warm.id).toBe(clean.id)
  expect(dump(d, warm.id)).toBe(dump(cold, clean.id))
  for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(d, warm.id, table), table).toEqual(order(cold, clean.id, table))
  return { patched: warm.patched, why: warm.why }
}
const repoOf = (files: Record<string, string>, from?: string) => {
  const repo = tmpDir('pm-adddel-')
  if (from) fs.cpSync(fixtureRepo(from), repo, { recursive: true })
  for (const [p, text] of Object.entries(files)) write(repo, p, text)
  const d = fresh(repo)
  index(d, repo)
  return { repo, d }
}
const PATCHED = { patched: true, why: undefined }

describe('#740 an added or deleted file patches the snapshot', () => {
  it('FR7970 FR7972 FR7973 TypeScript: a file with symbols, one owned by a new CODEOWNERS team, an empty one and one other files import are added and deleted by a patch', () => {
    const { repo, d } = repoOf({
      CODEOWNERS: '* @acme/core\n/packages/billing/ @acme/billing\n/packages/format/src/zz*.ts @acme/zz\n',
      'docs/guide.md': '# Guide\nCall `zzHelper` to help.\n',
    }, 'ts-invoicing')
    // In the middle of the file order, importing another file, with a documentation comment that links to it.
    expect(step(repo, d, () => write(repo, 'packages/format/src/aaa.ts', 'import { formatAmount } from "./currency";\n/** Uses {@link formatAmount}. */\nexport function aaa(x: number): string {\n  return formatAmount(x, "EUR");\n}\nexport class Box {\n  size = 1;\n  get(): number {\n    return this.size;\n  }\n}\n'))).toEqual(PATCHED)
    // Owned by a team no other file has, and named by a doc.
    expect(step(repo, d, () => write(repo, 'packages/format/src/zz.ts', 'export function zzHelper(): number {\n  return 1;\n}\n'))).toEqual(PATCHED)
    expect(step(repo, d, () => write(repo, 'packages/billing/src/empty.ts', ''))).toEqual(PATCHED)
    // Deleted: the team goes with the only file it owned, and the doc's mention no longer resolves.
    expect(step(repo, d, () => remove(repo, 'packages/format/src/zz.ts'))).toEqual(PATCHED)
    // A file other files import: the importers are analysed again, and their imports no longer resolve.
    expect(step(repo, d, () => remove(repo, 'packages/billing/src/invoice.ts'))).toEqual(PATCHED)
    // Added back, with one file removed and another added at the end of the file order (a tree no earlier index sealed).
    expect(step(repo, d, () => {
      write(repo, 'packages/billing/src/invoice.ts', fs.readFileSync(path.join(fixtureRepo('ts-invoicing'), 'packages/billing/src/invoice.ts'), 'utf8'))
      remove(repo, 'packages/format/src/aaa.ts')
      write(repo, 'packages/legacy/src/zlast.ts', 'export const last = 1;\n')
    })).toEqual(PATCHED)
  }, 600_000)

  it('FR7971 FR7973 Go: a file added between others, which an untouched caller now calls, and a file deleted are patched', () => {
    const { repo, d } = repoOf({
      'go.mod': 'module example.test/adddel\n\ngo 1.22\n',
      'pkg/a.go': 'package pkg\n\nfunc Fa() int { return 1 }\n',
      'pkg/c.go': 'package pkg\n\nfunc Fc() int { return 1 }\n',
      'pkg/e.go': 'package pkg\n\nfunc Fe() int { return 1 }\n',
      'pkg/z.go': 'package pkg\n\nfunc caller() int { return Fb() + Fa() }\n',
    })
    expect(step(repo, d, () => write(repo, 'pkg/b.go', 'package pkg\n\n// Fb helps.\nfunc Fb() int { return Fa() }\n\ntype T struct{}\n\nfunc (T) M() {}\n'))).toEqual(PATCHED)
    expect(step(repo, d, () => remove(repo, 'pkg/c.go'))).toEqual(PATCHED)
    expect(step(repo, d, () => remove(repo, 'pkg/b.go'))).toEqual(PATCHED)
  }, 600_000)

  it('FR7974 a file that fails, one that reads an environment variable, and Python and C# files build whole, and say why', () => {
    const ts = repoOf({}, 'ts-invoicing')
    expect(step(ts.repo, ts.d, () => write(ts.repo, 'packages/format/src/blob.ts', Buffer.from([0xff, 0xfe, 0x00, 0x41])))).toEqual({ patched: false, why: 'the files differ: packages/format/src/blob.ts is added and no patching adapter analyses it' })
    expect(step(ts.repo, ts.d, () => write(ts.repo, 'packages/format/src/home.ts', 'export const home = process.env.HOME ?? "";\n'))).toEqual({ patched: false, why: 'packages/format/src/home.ts reads an environment variable' })
    expect(step(ts.repo, ts.d, () => { remove(ts.repo, 'packages/format/src/home.ts'); write(ts.repo, 'packages/format/src/away.ts', 'export const away = 1;\n') })).toEqual({ patched: false, why: 'packages/format/src/home.ts reads an environment variable' })
    const py = repoOf({ 'app/a.py': 'def a():\n    return 1\n', 'app/c.py': 'def c():\n    return a()\n' })
    expect(step(py.repo, py.d, () => write(py.repo, 'app/b.py', 'def b():\n    return 2\n')).patched).toBe(false)
    expect(step(py.repo, py.d, () => remove(py.repo, 'app/a.py'))).toEqual({ patched: false, why: 'the files differ: 0 added, 1 removed (app/a.py)' })
    const cs = repoOf({
      'Lib/Lib.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
      'Lib/A.cs': 'namespace Demo; public class A { public int Run() => 1; }\n',
      'Lib/C.cs': 'namespace Demo; public class C { public int Run() => new A().Run(); }\n',
    })
    expect(step(cs.repo, cs.d, () => write(cs.repo, 'Lib/B.cs', 'namespace Demo; public class B { public int Run() => 2; }\n')).patched).toBe(false)
    expect(step(cs.repo, cs.d, () => { remove(cs.repo, 'Lib/A.cs'); write(cs.repo, 'Lib/C.cs', 'namespace Demo; public class C { public int Run() => 3; }\n') })).toEqual({ patched: false, why: 'the files differ: 0 added, 1 removed (Lib/A.cs)' })
  }, 600_000)
})
