import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, indexedDataDir, indexedRepo, tmpDir } from './helpers.js'

// #841: a file an adapter hands to the syntax tier by its own inputs stays handed there while an edit elsewhere patches the snapshot.
// Extra.cs sits in the project's directory but is not one of its compile items: the adapter fails it with not_in_any_project, and the syntax tier reads it.
const project = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup><ItemGroup><Compile Include="Calc.cs" /><Compile Include="Use.cs" /></ItemGroup></Project>'
const files: Record<string, string> = {
  'App/App.csproj': project,
  'App/Calc.cs': 'namespace App;\npublic static class Calc { public static int Add(int a, int b) => a + b; }\n',
  'App/Use.cs': 'namespace App;\npublic class Use { public int Run() => Calc.Add(1, 1); }\n',
  'App/Extra.cs': 'namespace App;\npublic class Extra { public int Id() => Helper(); int Helper() => 1; }\n',
}
const dump = (dataDir: string, id: string) => { const r = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Writes an edit, indexes it, and checks the snapshot equals a clean index of the same tree. */
async function reindexed(repo: string, dataDir: string, edits: Record<string, string>) {
  for (const [p, text] of Object.entries(edits)) fs.writeFileSync(path.join(repo, p), text)
  const r = cli(['--data-dir', dataDir, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(r.status, r.stderr).toBe(0)
  const clean = await indexedDataDir(repo)
  const id = /snapshot (snap_\w+) published/.exec(r.stdout)![1]!
  expect(id).toBe(clean.snapshotId)
  expect(dump(dataDir, id)).toBe(dump(clean.dataDir, clean.snapshotId))
  return { patched: r.stderr.includes('"msg":"patching snapshot"'), whole: /snapshot built whole: (.*)/.exec(r.stdout + r.stderr)?.[1] ?? null, out: r.stdout }
}

describe('#841 a C# file that is not a compile item of its project', () => {
  it('FR9060 FR9061 FR9065 stays in the syntax tier while a body edit in a project patches the snapshot, which equals a clean index', async () => {
    const { repo, dataDir } = await indexedRepo(files)
    const edit = await reindexed(repo, dataDir, { 'App/Calc.cs': files['App/Calc.cs']!.replace('a + b', 'b + a') })
    expect([edit.patched, edit.whole]).toEqual([true, null])
    expect(edit.out).toContain('not_in_any_project')
    // And again, from the patched snapshot.
    expect((await reindexed(repo, dataDir, { 'App/Use.cs': files['App/Use.cs']!.replace('(1, 1)', '(2, 2)') })).patched).toBe(true)
  }, 240000)

  // #843 with #844: an adapter that failed a file has its other facts checked for symbols it never delivered; a re-analysed file's are delivered.
  it('FR9061 a file whose `using` names a namespace patches beside it, and each snapshot equals a clean index', async () => {
    const { repo, dataDir } = await indexedRepo({
      ...files,
      'App/App.csproj': project.replace('<Compile Include="Use.cs" />', '<Compile Include="Use.cs" /><Compile Include="Lib.cs" /><Compile Include="Imp.cs" /><Compile Include="Probe.cs" />'),
      'App/Lib.cs': 'namespace App.Lib;\npublic static class Box { public static int Get() => 1; }\n',
      'App/Imp.cs': 'using App.Lib;\nnamespace App;\npublic class Imp { public int Run() => Box.Get() + Calc.Add(1, 2); }\n',
    })
    expect((await reindexed(repo, dataDir, { 'App/Imp.cs': 'using App.Lib;\nnamespace App;\npublic class Imp { public int Run() => Box.Get() + Calc.Add(2, 1); }\n' })).patched).toBe(true)
    expect((await reindexed(repo, dataDir, { 'App/Lib.cs': 'namespace App.Lib;\npublic static class Box { public static int Get() => 2; }\n' })).patched).toBe(true)
    await reindexed(repo, dataDir, { 'App/Probe.cs': 'namespace App.Lib;\npublic static class Probe { public static int Value => 1; }\n' })
  }, 240000)

  it('FR9062 builds whole when the file itself changes', async () => {
    const { repo, dataDir } = await indexedRepo(files)
    const edit = await reindexed(repo, dataDir, { 'App/Extra.cs': files['App/Extra.cs']!.replace('=> 1;', '=> 2;') })
    expect(edit.patched).toBe(false)
    expect(edit.whole).toContain('fell back and its inputs changed')
  }, 240000)
})

describe('#841 a fallback the adapter\'s death caused', () => {
  it('FR9063 is not a function of the inputs: the next index builds the snapshot whole', () => {
    const repo = fs.realpathSync(tmpDir('pm-fall-'))
    for (const [p, text] of Object.entries({ 'tsconfig.json': '{}\n', 'a.ts': 'export const a = 1\n', 'die.ts': 'export const die = 2\n' })) fs.writeFileSync(path.join(repo, p), text)
    fs.writeFileSync(`${repo}.die`, '')
    const env = { PROOFMESH_TS_ADAPTER: path.join(import.meta.dirname, 'fake-adapters', 'ts-precise.mjs'), PROOFMESH_INDEX_BATCH: '1', PROOFMESH_LOG_LEVEL: 'debug' }
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    expect(cli(['--data-dir', d, 'index', repo], env).stdout).toContain('could not analyse 1 file')
    fs.appendFileSync(path.join(repo, 'a.ts'), 'export const b = 3\n')
    const again = cli(['--data-dir', d, 'index', repo], env)
    expect(again.status, again.stderr).toBe(0)
    expect(again.stdout).toContain('snapshot built whole: it records fallbacks')
  }, 240000)
})

describe('#841 a file the TypeScript adapter fails by its content', () => {
  it('FR9064 stays in the syntax tier while an edit elsewhere patches the snapshot, which equals a clean index', async () => {
    const repo = fs.realpathSync(tmpDir('pm-fall-'))
    fs.cpSync(fixtureRepo('ts-module'), repo, { recursive: true })
    fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const other = 1\n')
    const env = { PROOFMESH_TS_ADAPTER: path.join(import.meta.dirname, 'fake-adapters', 'ts-precise.mjs') }
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    expect(cli(['--data-dir', d, 'index', repo], env).stdout).toContain('compile_error')
    fs.appendFileSync(path.join(repo, 'src/other.ts'), 'export const more = 2\n')
    const again = cli(['--data-dir', d, 'index', repo], { ...env, PROOFMESH_LOG_LEVEL: 'debug' })
    expect(again.status, again.stderr).toBe(0)
    expect(again.stderr).toContain('"msg":"patching snapshot"')
    const clean = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', clean, ...args]).status).toBe(0)
    const id = /snapshot (snap_\w+) published/.exec(again.stdout)![1]!
    expect(/snapshot (snap_\w+) published/.exec(cli(['--data-dir', clean, 'index', repo], env).stdout)![1]).toBe(id)
    expect(dump(d, id)).toBe(dump(clean, id))
  }, 240000)
})
