import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256 } from '../src/core/hash.js'
import { AdapterProcess } from '../src/indexer/adapter-host.js'
import { fileKeys, splitByFile } from '../src/indexer/fact-cache.js'
import { BUILT_IN } from '../src/indexer/languages.js'
import { cli, indexedDataDir, indexedRepo, ROOT, tmpDir } from './helpers.js'

const project = (items = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup>${items}</ItemGroup></Project>`

/** App references Lib. U2 imports Lib and names Missing, which no file declares; U3 uses an attribute and an extension method no file declares. */
const files: Record<string, string> = {
  'Lib/Lib.csproj': project(),
  'App/App.csproj': project('<ProjectReference Include="../Lib/Lib.csproj" />'),
  'Lib/Calc.cs': 'namespace Lib;\npublic static class Calc { public static int Add(int a, int b) => a + b; }\npublic partial class Box { public int Open() => 1; }\n',
  'App/U1.cs': 'public static class U1 { public static int Run() => Lib.Calc.Add(1, 1) + new Lib.Box().Open(); }\n',
  'App/U2.cs': 'using Lib;\nnamespace App;\npublic class U2 { public int Run() => Calc.Add(2, 2) + Missing.Value; }\n',
  'App/U3.cs': 'namespace App;\n[Tagged]\npublic class U3 { public string Show(object o) => o.Describe(); }\n',
}

/** The facts the adapter gives each file on a cold run, and the key the core caches them under. */
async function analysed(source: Record<string, string>): Promise<Map<string, { key: string; facts: string }>> {
  const dir = tmpDir('pm-cs-added-')
  for (const [p, text] of Object.entries(source)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text) }
  const list = Object.keys(source).sort().map((p) => ({ path: p, content_hash: sha256(source[p]!), language: p.endsWith('.cs') ? 'csharp' : 'csharp-config' }))
  const hashOf = new Map(list.map((f) => [f.path, f.content_hash]))
  const sources = list.filter((f) => f.language === 'csharp').map((f) => f.path)
  const adapter = new AdapterProcess(BUILT_IN.find((a) => a.id === 'csharp')!.entry()!)
  try {
    const init = await adapter.initialize({ protocol_version: '1.6', workspace: dir, repository_root: dir, analysis_mode: 'no_execution', files: list, config: { unit_fingerprints: true } })
    const facts = splitByFile(await adapter.analyze(sources), sources)
    const keys = fileKeys({ repository: 'r', adapter: init.adapter, analysisMode: 'no_execution', config: {}, externalInputs: init.external_inputs ?? [], configs: list.filter((f) => f.language !== 'csharp').map((f) => ({ path: f.path, hash: f.content_hash })), sources, units: init.units, hashOf: (p) => hashOf.get(p) })
    return new Map(sources.map((p) => [p, { key: keys.get(p)!, facts: JSON.stringify(facts.get(p)) }]))
  } finally {
    await adapter.shutdown()
    fs.rmSync(dir, { recursive: true })
  }
}

const baseline = analysed(files)

/**
 * Adds files and compares every file there was with a cold run of the new tree: a file whose key is unchanged would be replayed, so its facts
 * must be the ones the cold run gives. Returns the files whose key the addition changes (analysed again) and those whose facts it changes.
 */
async function add(added: Record<string, string>, before: Promise<Map<string, { key: string; facts: string }>> = baseline, base = files) {
  const was = await before, after = await analysed({ ...base, ...added })
  for (const p of Object.keys(added)) expect(after.get(p)!.facts).toContain('"status":"ok"')
  const others = [...after].filter(([p]) => was.has(p))
  const again = others.filter(([p, a]) => a.key !== was.get(p)!.key).map(([p]) => p)
  const changed = others.filter(([p, a]) => a.facts !== was.get(p)!.facts).map(([p]) => p)
  expect(changed.filter((p) => !again.includes(p)), 'a replayed file would hold facts a cold index does not give').toEqual([])
  return { again, changed }
}

const ALL = ['App/U1.cs', 'App/U2.cs', 'App/U3.cs']

describe('FR8590 a file no other file can read is analysed alone when it is added', () => {
  it.each<[string, Record<string, string>]>([
    ['a type in the global namespace', { 'App/U9.cs': 'public static class U9 { public static int Run() => 9; }\n' }],
    ['a type in a namespace other files declare but no `using` names, which calls the library', { 'App/Quiet.cs': 'namespace App;\npublic class Quiet { public int Run() => Lib.Calc.Add(9, 9); }\n' }],
    ['a member whose name other files use, on a type they do not name', { 'App/U9.cs': 'public static class U9 { public static int Run() => 9; public static int Add(int a, int b) => a; }\n' }],
    ['two such files at once', { 'App/U9.cs': 'public static class U9 { public static int Run() => 9; }\n', 'Lib/Lone.cs': 'public class Lone { public int Size() => Lib.Calc.Add(1, 2); }\n' }],
  ])('%s', async (_, added) => {
    expect(await add(added)).toEqual({ again: [], changed: [] })
  })

  it('a file whose body starts naming it re-analyses only that file (FR11962), and removing it again re-analyses nothing else', async () => {
    const u9 = { 'App/U9.cs': 'public static class U9 { public static int Run() => 9; }\n' }
    const withU9 = { ...files, ...u9 }
    const named = await add({ 'App/U1.cs': files['App/U1.cs']!.replace('Open();', 'Open() + U9.Run();') }, analysed(withU9), withU9)
    expect(named.again).toEqual(['App/U1.cs'])
    const removed = await baseline, had = await analysed(withU9)
    expect([...removed].filter(([p, a]) => a.key !== had.get(p)!.key).map(([p]) => p)).toEqual([])
  }, 60000)
})

describe('FR8591 a file that another file can read re-analyses the files that can read it when it is added', () => {
  it.each<[string, Record<string, string>, string[], string[]]>([
    // U2.cs names it in a body only, so it alone is analysed again (FR11962).
    ['a type another file names', { 'App/Missing.cs': 'namespace App;\npublic static class Missing { public static int Value => 1; }\n' }, ['App/U2.cs'], ['App/U2.cs']],
    // U3.cs writes it on its class, outside a body, so only the files that can bind it are analysed again (FR12121).
    ['an attribute another file writes without its suffix', { 'App/Tagged.cs': 'namespace App;\npublic class TaggedAttribute : System.Attribute { }\n' }, ['App/U3.cs'], ['App/U3.cs']],
    ['an extension method', { 'App/More.cs': 'public static class More { public static string Describe(this object o) => ""; }\n' }, ALL, ['App/U3.cs']],
    ['a part of a partial type', { 'Lib/BoxMore.cs': 'namespace Lib;\npublic partial class Box { public int Open(int x) => x; }\n' }, ['App/U1.cs', 'App/U2.cs', 'App/U3.cs', 'Lib/Calc.cs'], []],
    // No file writes Deep or Thing (FR11962).
    ['a namespace no other file declares', { 'App/Deep.cs': 'namespace App.Deep;\npublic class Thing { }\n' }, [], []],
    ['a global using', { 'App/Usings.cs': 'global using System.Text;\n' }, ALL, []],
    ['an assembly attribute', { 'App/Info.cs': '[assembly: System.Reflection.AssemblyDescription("x")]\npublic class Info { }\n' }, ALL, []],
    ['a top-level statement', { 'App/Program.cs': 'System.Console.WriteLine(1);\n' }, ALL, []],
    ['a syntax error', { 'App/Broken.cs': 'public class Broken { public int Run( => 1; }\n' }, ALL, []],
  ])('%s', async (_, added, again, changed) => {
    const result = await add(added)
    expect(result.again).toEqual(again)
    for (const p of changed) expect(result.changed).toContain(p)
  })
})

const dump = (dataDir: string, snapshotId: string) => {
  const result = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

/** Writes (or with null, deletes) a file, indexes again and checks the snapshot holds what a clean index of the same tree does. */
async function reindexed(repo: string, dataDir: string, file: string, text: string | null) {
  if (text === null) fs.rmSync(path.join(repo, file))
  else fs.writeFileSync(path.join(repo, file), text)
  const result = cli(['--data-dir', dataDir, 'index', repo])
  expect(result.status, result.stderr).toBe(0)
  const clean = await indexedDataDir(repo)
  expect(dump(dataDir, clean.snapshotId)).toBe(dump(clean.dataDir, clean.snapshotId))
  return result.stdout
}

describe('FR8592 adding or removing a file no other file reads reuses the facts of every other file', () => {
  const unit = (n: number) => `public static class U${n} { public static int Run() => Lib.Calc.Add(${n}, 1) + Lib.Other.Name().Length; }\n`
  const repoFiles = {
    'Lib/Lib.csproj': project(),
    'Lib/Calc.cs': 'namespace Lib;\npublic static class Calc { public static int Add(int a, int b) => a + b; }\n',
    'Lib/Other.cs': 'namespace Lib; public static class Other { public static string Name() => "other"; }\n',
    'App/App.csproj': project('<ProjectReference Include="../Lib/Lib.csproj" />'),
    ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`App/U${n}.cs`, unit(n)])),
  }

  it('the issue\'s U9 is the only file analysed when added, none is when another such file is removed, and both seal what a clean index does', async () => {
    const { repo, dataDir } = await indexedRepo(repoFiles)
    expect(await reindexed(repo, dataDir, 'App/U9.cs', 'public static class U9 { public static int Run() => 9; }\n')).toContain('reused the facts of 10 of 11 files')
    // U8, which no file names either, is removed: no other file is analysed.
    expect(await reindexed(repo, dataDir, 'App/U8.cs', null)).toContain('reused the facts of 10 of 10 files')
  }, 120000)
})

describe('FR9022 and FR9023 a file whose namespace another file imports is analysed with only the files whose `using` names it', () => {
  it.each<[string, Record<string, string>, string[]]>([
    ['FR9022: a type in a namespace another file imports re-analyses the importer alone', { 'Lib/Extra.cs': 'namespace Lib;\npublic class Extra { }\n' }, ['App/U2.cs']],
    ['FR9022: two types in a namespace no `using` names re-analyse no other file', { 'Lib/Sub.cs': 'namespace Lib.Deep;\npublic class Sub { }\n', 'Lib/Sub2.cs': 'namespace Lib.Deep;\npublic class Sub2 { }\n' }, []],
  ])('%s', async (_, added, again) => {
    expect((await add(added)).again).toEqual(again)
  })

  it('FR9022: in a repository, adding a type to an imported namespace analyses it and its one importer, and seals what a clean index does', async () => {
    const { repo, dataDir } = await indexedRepo({
      'Lib/Lib.csproj': project(),
      'Lib/Calc.cs': 'namespace Lib;\npublic static class Calc { public static int Add(int a, int b) => a + b; }\n',
      'App/App.csproj': project('<ProjectReference Include="../Lib/Lib.csproj" />'),
      'App/U1.cs': 'using Lib;\nnamespace App;\npublic static class U1 { public static int Run() => Calc.Add(1, 1); }\n',
      ...Object.fromEntries([2, 3, 4, 5, 6].map((n) => [`App/U${n}.cs`, `namespace App;\npublic static class U${n} { public static int Run() => Lib.Calc.Add(${n}, 1); }\n`])),
    })
    expect(await reindexed(repo, dataDir, 'Lib/Probe.cs', 'namespace Lib;\npublic static class Probe { public static int Value => 1; }\n')).toContain('reused the facts of 6 of 8 files')
  }, 120000)

  it('FR9023: removing it again re-analyses the importer alone, and a cold index of either tree gives every file the facts a replay would', async () => {
    const extra = { 'Lib/Extra.cs': 'namespace Lib;\npublic class Extra { }\n' }
    const withExtra = { ...files, ...extra }
    const had = await analysed(withExtra), removed = await baseline
    expect([...removed].filter(([p, a]) => a.key !== had.get(p)!.key).map(([p]) => p)).toEqual(['App/U2.cs'])
    expect([...removed].filter(([p, a]) => a.facts !== had.get(p)!.facts).map(([p]) => p)).toEqual(['App/U2.cs'])
  }, 60000)
})

// #844; FR9027 is the traceability entry and changelog line of FR9020 to FR9026.
describe('FR9026 the C# adapter is version 0.1.12 or later, so fact caches keyed before usings had units of their own are analysed again', () => {
  it('FR9026 reports the version in its handshake', () => {
    const v = /const string AdapterVersion = "0\.1\.(\d+)";/.exec(fs.readFileSync(`${ROOT}/adapters/csharp/Program.cs`, 'utf8'))
    expect(Number(v?.[1])).toBeGreaterThanOrEqual(12)
  })
})
