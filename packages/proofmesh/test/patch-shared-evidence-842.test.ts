import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, indexedDataDir, indexedRepo } from './helpers.js'

// #842: paths with the same bytes share evidence objects; rewriting one of them must not make the next index build the whole snapshot.
const project = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>'
const UTIL = 'namespace Util;\npublic static class Calc { public static int Add(int a, int b) => a + b; public static int Twice(int a) => Add(a, a); }\n'
const cs: Record<string, string> = {
  'A/A.csproj': project, 'B/B.csproj': project, 'C/C.csproj': project,
  'A/Util.cs': UTIL, 'B/Util.cs': UTIL,
  'C/Use.cs': 'namespace C;\npublic class Use { public int Run() => Util.Calc.Add(1, 2); }\n',
}
const ts: Record<string, string> = {
  'package.json': '{"name":"dup"}\n', 'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
  'src/a/util.ts': 'export const one = 1\n/** Doubles a number. */\nexport function twice(n: number): number { return n * 2 }\n',
  'src/b/util.ts': 'export const one = 1\n/** Doubles a number. */\nexport function twice(n: number): number { return n * 2 }\n',
  'src/main.ts': 'import { twice } from "./a/util"\nexport const run = () => twice(2)\n',
}
const dump = (dataDir: string, id: string) => { const r = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Writes an edit (a null deletes the file), indexes it, and checks the snapshot equals a clean index of the same tree. */
async function reindexed(repo: string, dataDir: string, edits: Record<string, string | null>) {
  for (const [p, text] of Object.entries(edits)) {
    if (text === null) fs.rmSync(path.join(repo, p))
    else { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
  }
  const r = cli(['--data-dir', dataDir, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(r.status, r.stderr).toBe(0)
  const clean = await indexedDataDir(repo)
  const id = /(snap_\w+)/.exec(r.stdout)?.[1] ?? r.stdout
  expect(id).toBe(clean.snapshotId)
  expect(dump(dataDir, id)).toBe(dump(clean.dataDir, clean.snapshotId))
  return { patched: r.stderr.includes('"msg":"patching snapshot"'), whole: /snapshot built whole: (.*)/.exec(r.stdout + r.stderr)?.[1] ?? null }
}

describe('#842 files with the same content', () => {
  it('FR9070 FR9071 a C# edit of one of two identical files patches the snapshot, which equals a clean index', async () => {
    const { repo, dataDir } = await indexedRepo(cs)
    const edit = await reindexed(repo, dataDir, { 'A/Util.cs': UTIL.replace('a + b', 'b + a') })
    expect([edit.patched, edit.whole]).toEqual([true, null])
    // The other one is edited too: now neither shares with the other, and an edit back makes them identical again.
    expect((await reindexed(repo, dataDir, { 'B/Util.cs': UTIL.replace('a + b', 'b + a') })).patched).toBe(true)
    expect((await reindexed(repo, dataDir, { 'A/Util.cs': UTIL })).patched).toBe(true)
  }, 300000)

  it('FR9072 a TypeScript edit of one of two identical files, and an edit that makes a file the copy of a later one, patch the snapshot and equal a clean index', async () => {
    const { repo, dataDir } = await indexedRepo(ts)
    const edit = await reindexed(repo, dataDir, { 'src/a/util.ts': ts['src/a/util.ts']!.replace('n * 2', 'n + n') })
    expect([edit.patched, edit.whole]).toEqual([true, null])
    const edited = ts['src/a/util.ts']!.replace('n * 2', 'n + n')
    // b/util.ts becomes a copy of the edited a/util.ts, then a/util.ts, which comes first, leaves and comes back as a copy of b/util.ts: each time the shared rows go to the first path that has the bytes.
    for (const edits of <Array<Record<string, string>>>[{ 'src/b/util.ts': edited }, { 'src/a/util.ts': 'export const one = 7\n' }, { 'src/b/util.ts': `${edited}export const two = 2\n` }, { 'src/a/util.ts': `${edited}export const two = 2\n` }]) expect((await reindexed(repo, dataDir, edits)).patched).toBe(true)
  }, 300000)

  it('FR9073 FR9074 adding a TypeScript file next to an edit of one of two identical files patches the snapshot, which equals a clean index', async () => {
    const { repo, dataDir } = await indexedRepo(ts)
    const edit = await reindexed(repo, dataDir, { 'src/a/util.ts': ts['src/a/util.ts']!.replace('n * 2', 'n + n'), 'src/c/new.ts': 'export const fresh = 3\n' })
    expect([edit.patched, edit.whole]).toEqual([true, null])
    // A third copy of the one that is still shared.
    expect((await reindexed(repo, dataDir, { 'src/c/util.ts': ts['src/b/util.ts']! })).patched).toBe(true)
    expect((await reindexed(repo, dataDir, { 'src/b/util.ts': null })).patched).toBe(true)
  }, 300000)
})
