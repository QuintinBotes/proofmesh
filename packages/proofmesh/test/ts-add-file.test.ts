import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #735 FR7944 (the entries and the changelog line): adding or deleting one TypeScript file re-analyses only the files that can see the difference. Each step edits a tree whose facts
// are cached, indexes it, and compares the snapshot with a cold index of the same tree: equal rows prove the reused facts are the cold ones.
const FILES: Record<string, string> = {
  'package.json': '{"name":"fx","private":true}',
  'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', strict: true, baseUrl: '.', paths: { '@app/*': ['src/a/*', 'src/b/*'] } }, include: ['src'] }),
  'src/main.ts': "import { helper } from './util'\nimport { lib } from './lib'\nimport { thing } from '@app/thing'\nimport { gone } from './missing'\nimport { deep } from './pkgdir'\nexport const all = [helper, lib, thing, gone, deep]\n",
  'src/util.ts': 'export const helper = 1\n',
  'src/lib/index.ts': "export const lib = 'dir'\n",
  'src/b/thing.ts': "export const thing = 'b'\n",
  'src/other.ts': 'export const other = 2\n',
  'src/globals.ts': 'export const flag = typeof GLOBAL_FLAG\n',
  'src/one.ts': "import { two } from './two'\nexport const one = two + 1\n",
  'src/two.ts': 'export const two = 2\n',
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const remove = (repo: string, p: string) => fs.rmSync(path.join(repo, p))
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
/** The index's snapshot and how many files it analysed again (all of them when it reused nothing). */
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  const reuse = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  return { id: /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!, analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : -1 }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#735 an added or deleted file re-analyses only the files that can see it', () => {
  const repo = tmpDir('pm-addfile-')
  let warm = ''
  beforeAll(() => {
    for (const [p, text] of Object.entries(FILES)) write(repo, p, text)
    warm = fresh(repo)
    index(warm, repo)
  }, 180_000)
  /** Edits the tree, indexes it from the warm cache, and checks the snapshot is the cold one; returns the number of files analysed again. */
  const step = (edit: () => void): number => {
    edit()
    const was = index(warm, repo), cold = fresh(repo)
    const clean = index(cold, repo)
    expect(was.id).toBe(clean.id)
    expect(dump(warm, was.id)).toBe(dump(cold, clean.id))
    return was.analysed
  }

  it('FR7940 FR7943 a module nothing imports is the only file analysed, added or deleted', () => {
    expect(step(() => write(repo, 'src/new.ts', 'export const added = 1\n'))).toBe(1)
    // Deleting a file nobody imports analyses none.
    expect(step(() => remove(repo, 'src/other.ts'))).toBeLessThanOrEqual(0)
    expect(step(() => write(repo, 'src/deeper/new2.ts', "import { two } from '../two'\nexport const n2 = two\n"))).toBe(1)
  }, 300_000)

  it('FR7941 FR7943 a file an import now resolves to, or no longer resolves to, re-analyses its importers alone', () => {
    // `./lib` names the directory index until a file lib.ts exists: the importer reads another file though its text is the same.
    expect(step(() => write(repo, 'src/lib.ts', "export const lib = 'file'\n"))).toBe(2)
    expect(step(() => remove(repo, 'src/lib.ts'))).toBeLessThanOrEqual(1)
    // A path alias tries `src/a` first.
    expect(step(() => write(repo, 'src/a/thing.ts', "export const thing = 'a'\n"))).toBe(2)
    expect(step(() => remove(repo, 'src/b/thing.ts'))).toBeLessThanOrEqual(0)
    // An import that named nothing resolves, with and without an extension and through a directory index.
    expect(step(() => write(repo, 'src/missing.ts', 'export const gone = 1\n'))).toBe(2)
    expect(step(() => write(repo, 'src/pkgdir/index.ts', 'export const deep = 1\n'))).toBe(2)
    // An import that named a file now names nothing.
    expect(step(() => remove(repo, 'src/util.ts'))).toBe(1)
    expect(step(() => write(repo, 'src/util.ts', 'export const helper = 3\n'))).toBe(2)
    // The importers of an edited file are analysed again, and no others: `one.ts` and `deeper/new2.ts` import `two.ts`.
    expect(step(() => write(repo, 'src/two.ts', 'export const two = 3\nexport const extra = 1\n'))).toBe(3)
  }, 300_000)

  it('FR7942 FR7943 a declaration every file can see re-analyses every file, added or deleted', () => {
    const all = Object.keys(FILES).filter((p) => /^src\/.*\.ts$/.test(p)).length
    for (const [p, text] of [
      ['src/ambient.d.ts', 'declare const GLOBAL_FLAG: number\n'],
      ['src/augment.ts', 'export {}\ndeclare global { interface Window { flag: number } }\n'],
      ['src/virtual.d.ts', "declare module 'virtual' { export const v: number }\n"],
      ['src/umd.d.ts', 'export as namespace Umd\nexport const u: number\n'],
      ['src/script.ts', 'const scripted = 1\n'],
    ] as const) {
      expect(step(() => write(repo, p, text)), `adding ${p}`).toBeGreaterThanOrEqual(all)
      expect(step(() => remove(repo, p)), `deleting ${p}`).toBeLessThanOrEqual(0)
    }
  }, 300_000)
})
