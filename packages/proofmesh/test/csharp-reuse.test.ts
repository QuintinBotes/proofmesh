import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256 } from '../src/core/hash.js'
import { AdapterProcess } from '../src/indexer/adapter-host.js'
import { fileKeys, splitByFile } from '../src/indexer/fact-cache.js'
import { BUILT_IN } from '../src/indexer/languages.js'
import { cli, indexedDataDir, indexedRepo, rows, tmpDir, withSnapshot } from './helpers.js'

const project = (items = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup>${items}</ItemGroup></Project>`

/** Every edit below is one replacement in one of these files. Lib is referenced by App; Other references nothing and nothing references it; Second links Lib's Shared.cs without referencing Lib. */
const files: Record<string, string> = {
  'Lib/Lib.csproj': project(),
  'App/App.csproj': project('<ProjectReference Include="../Lib/Lib.csproj" />'),
  'Other/Other.csproj': project(),
  'Second/Second.csproj': project('<Compile Include="../Lib/Shared.cs" />'),
  'Lib/Calc.cs': `namespace Lib;
public static class Calc
{
    private static int seen = 1;
    public const int Limit = 5;
    public static int Add(int a, int b)
    {
        var sum = a + b;
        return sum;
    }
    public static int Twice(int a) { return Add(a, a); }
    public static int Take(byte small) => small;
    public static int Take(long big) => (int)big;
}
`,
  'Lib/Other.cs': `namespace Lib;
public static class Other { public static string Name(int times = 1) => "other"; }
public enum Level { Low = 1, High = 2 }
`,
  'Lib/Box.cs': `namespace Lib;
public partial class Box { public int Size { get; set; } = 3; public int Open() { return Size; } partial void Filled(); }
`,
  'Lib/BoxMore.cs': `namespace Lib;
public partial class Box { public int Close() { return Open(); } }
public interface IShelf { int Count(); }
`,
  'Lib/Shared.cs': `namespace Lib;
public partial class Shared { public int Id() { return 1; } }
`,
  'App/Use.cs': `using Lib;
namespace App;
public class Use : IShelf
{
    public int Count() { return Calc.Take(Calc.Limit); }
    public int Run() { return Calc.Add(1, 2) + Other.Name().Length + new Box().Open() + (int)Level.High; }
    public string Text() => "text".Trimmed();
}
`,
  'App/Extensions.cs': `namespace App;
public static class Extensions { public static string Trimmed(this object value) => "x"; }
`,
  'App/Program.cs': `var total = new App.Use().Run();
System.Console.WriteLine(total);
`,
  // The receiver of a package's lambda has no type, so the call is matched by the property's name across every project (FR023).
  'App/Lookup.cs': `namespace App;
public class Lookup { public void Go(Missing.Package p) { p.With(x => x.Depot.Fetch(1)); } }
`,
  'Other/Depot.cs': `namespace Elsewhere;
public class Depot { public int Fetch(int id) { return id; } }
public class Holder { public Depot Depot { get; set; } = new(); }
`,
  'Second/UseShared.cs': `namespace Second;
public class UseShared { public int Run() => new Lib.Shared().Id(); }
`,
}

/** The facts the adapter gives each file on a cold run, and the key the core caches them under. */
async function analysed(source: Record<string, string>): Promise<Map<string, { key: string; facts: string }>> {
  const dir = tmpDir('pm-cs-reuse-')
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
 * Makes one edit and compares with a cold run of the edited tree: a file whose key is unchanged would be replayed, so its facts must be the
 * ones the cold run gives. `again` and `changed` are the other files whose key and whose facts the edit changes.
 */
async function edit(file: string, from: string | RegExp, to: string, also: Record<string, string> = {}) {
  expect(files[file]).toMatch(from)
  const before = await baseline, after = await analysed({ ...files, ...also, [file]: files[file]!.replace(from, to) })
  const others = [...after].filter(([p]) => p !== file && before.has(p))
  expect(after.get(file)!.key).not.toBe(before.get(file)!.key)
  const again = others.filter(([p, a]) => a.key !== before.get(p)!.key).map(([p]) => p)
  const changed = others.filter(([p, a]) => a.facts !== before.get(p)!.facts).map(([p]) => p)
  expect(changed.filter((p) => !again.includes(p)), 'a replayed file would hold facts a cold index does not give').toEqual([])
  return { again, changed }
}

const APP = ['App/Extensions.cs', 'App/Lookup.cs', 'App/Program.cs', 'App/Use.cs']
const LIB = ['Lib/Box.cs', 'Lib/BoxMore.cs', 'Lib/Calc.cs', 'Lib/Other.cs', 'Lib/Shared.cs']
const but = (list: string[], file: string) => list.filter((p) => p !== file)
const USE = ['App/Use.cs']

describe('FR7860 an edit inside a body re-analyses its own file', () => {
  it.each<[string, string, string | RegExp, string]>([
    ['a longer body, which moves the declarations after it', 'Lib/Calc.cs', 'var sum = a + b;', 'var sum = a;\n        sum += b;\n        System.Console.WriteLine(sum);'],
    ['a call the body did not make', 'Lib/Calc.cs', 'return Add(a, a);', 'return Add(a, Take(1L));'],
    ['an expression body', 'Lib/Other.cs', '=> "other"', '=> "other!"'],
    ['a field initializer', 'Lib/Calc.cs', 'seen = 1', 'seen = 1000'],
    ['a property initializer', 'Lib/Box.cs', '= 3;', '= 30000;'],
    ['a body of a partial part', 'Lib/Box.cs', 'return Size;', 'return Size + 1000;'],
    ['a body of a file linked into another project', 'Lib/Shared.cs', 'return 1;', 'return 1000;'],
    ['a comment before every declaration', 'Lib/Calc.cs', 'namespace Lib;', '// Adds. é\nnamespace Lib;\n\n/// <summary>Sums.</summary>'],
    ['a body in the dependent project', 'App/Use.cs', 'Calc.Add(1, 2)', 'Calc.Add(1, 200)'],
    ['a body a name match reaches', 'Other/Depot.cs', 'return id;', 'return id + 1000;'],
  ])('%s', async (_, file, from, to) => {
    expect(await edit(file, from, to)).toEqual({ again: [], changed: [] })
  })
})

describe('FR7861 an edit to what other files read re-analyses the project and the projects that reference it', () => {
  // Second links Lib/Shared.cs but not the other files, and Other reads nothing, so neither is analysed again. Calc.cs and Other.cs declare
  // types only Use.cs names, inside bodies, so an edit to either re-analyses Use.cs alone (FR11962).
  it.each<[string, string, string | RegExp, string, string[], string[]?]>([
    ['a signature', 'Lib/Calc.cs', 'Add(int a, int b)', 'Add(string a, int b)', ['App/Use.cs'], USE],
    ['an overload that is a better match', 'Lib/Other.cs', '=> "other"; }', '=> "other"; public static string Name() => ""; }', ['App/Use.cs'], USE],
    ['an overload before one of the same name, which renumbers it', 'Lib/Calc.cs', 'public static int Take(byte small)', 'public static int Take() => 0; public static int Take(byte small)', ['App/Use.cs'], USE],
    ['a parameter that loses its default', 'Lib/Other.cs', 'int times = 1', 'int times', ['App/Use.cs'], USE],
    ['a constant the overload of a call depends on', 'Lib/Calc.cs', 'Limit = 5', 'Limit = 500', ['App/Use.cs'], USE],
    ['a type that moves to another namespace', 'Lib/Other.cs', 'namespace Lib;', 'namespace Lib.Deep;', ['App/Use.cs'], USE],
    ['a partial part that takes the type\'s header', 'Lib/BoxMore.cs', 'public partial class Box {', 'public partial class Box : IShelf { public int Count() => 1;', ['App/Use.cs', 'Lib/Box.cs']],
    ['an attribute', 'Lib/Calc.cs', 'public static int Twice', '[System.Obsolete("no", true)] public static int Twice', [], USE],
    ['an interface member that gets a body', 'Lib/BoxMore.cs', 'int Count();', 'int Count() => 0;', []],
    ['an enum value', 'Lib/Other.cs', 'High = 2', 'High = 20', [], USE],
    ['a directive', 'Lib/Other.cs', 'namespace Lib;', '#nullable disable\nnamespace Lib;', [], USE],
    ['a directive in a body', 'Lib/Calc.cs', 'var sum = a + b;', '\n#pragma warning disable CS0168\n        var sum = a + b;', [], USE],
    ['a partial method that gets its implementation', 'Lib/BoxMore.cs', 'public int Close()', 'partial void Filled() { } public int Close()', []],
    ['a global using', 'Lib/Other.cs', 'namespace Lib;', 'global using System.Text;\nnamespace Lib;', []],
    ['a syntax error', 'Lib/Other.cs', '=> "other";', '=> "other"', []],
  ])('%s', async (_, file, from, to, changed, again) => {
    const result = await edit(file, from, to)
    expect(result.again).toEqual(again ?? [...APP, ...but(LIB, file)])
    for (const p of changed) expect(result.changed).toContain(p)
  })

  it('an extension method, and an accessor that uses its backing field', async () => {
    const closer = await edit('App/Extensions.cs', '=> "x"; }', '=> "x"; public static string Trimmed(this string value) => "y"; }')
    expect(closer).toEqual({ again: but(APP, 'App/Extensions.cs'), changed: ['App/Use.cs'] })
    expect((await edit('Lib/Box.cs', '{ get; set; } = 3;', '{ get => field; set; }')).again).toEqual([...APP, ...but(LIB, 'Lib/Box.cs')])
    expect((await edit('Lib/Box.cs', '{ get; set; } = 3;', '{ get => field + 1; set; }')).again).toEqual([...APP, ...but(LIB, 'Lib/Box.cs')])
  })

  it('a top-level statement, whose names other files see, re-analyses its project', async () => {
    expect((await edit('App/Program.cs', 'WriteLine(total)', 'WriteLine(total + 1)')).again).toEqual(but(APP, 'App/Program.cs'))
  })

  it('a file added to a project re-analyses it', async () => {
    const added = await edit('App/Use.cs', 'Calc.Add(1, 2)', 'Calc.Add(1, 3)', { 'App/New.cs': 'namespace App; public static class Closer { public static string Trimmed(this string value) => "z"; }' })
    expect(added.again).toEqual(but(APP, 'App/Use.cs'))
  })
})

describe('FR7862 an input from outside the referenced projects has a key of its own', () => {
  it('a name match re-analyses the file it answers when its answer changes, and no other file of the project', async () => {
    // Other.csproj is not referenced by App, so only Lookup.cs, whose call it answers, is analysed again.
    expect(await edit('Other/Depot.cs', 'public int Fetch(int id)', 'public int Fetch(int id, int more)')).toEqual({ again: ['App/Lookup.cs'], changed: ['App/Lookup.cs'] })
    // Lookup.cs writes Depot, a type Depot.cs declares only bodies name, so any change to what Depot.cs declares re-analyses it (FR11962).
    expect(await edit('Other/Depot.cs', 'public class Holder', 'public class Unrelated { public int Fetch(int id) => id; }\npublic class Holder')).toEqual({ again: ['App/Lookup.cs'], changed: [] })
  })

  it('a part of a linked type that moves in the project it is linked from re-analyses the project that only links it', async () => {
    const header = 'public partial class Shared : System.IDisposable { public void Dispose() { } }'
    const moved = await edit('Lib/BoxMore.cs', 'public interface IShelf', `${header}\npublic interface IShelf`)
    expect(moved.again).toEqual([...APP, ...but(LIB, 'Lib/BoxMore.cs'), 'Second/UseShared.cs'])
    expect(moved.changed).toContain('Second/UseShared.cs')
  })
})

const dump = (dataDir: string, snapshotId: string) => {
  const result = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

/** Writes an edit, indexes it and checks the snapshot holds what a clean index of the same tree does. */
async function reindexed(repo: string, dataDir: string, file: string, text: string) {
  fs.writeFileSync(path.join(repo, file), text)
  const result = cli(['--data-dir', dataDir, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
  expect(result.status, result.stderr).toBe(0)
  const clean = await indexedDataDir(repo)
  expect(dump(dataDir, clean.snapshotId)).toBe(dump(clean.dataDir, clean.snapshotId))
  return { stdout: result.stdout, patched: /"msg":"patch writes the files whose facts changed","files":1\b/.test(result.stderr) && !result.stderr.includes('snapshot not patched') }
}

describe('FR7863 a C# body edit patches the snapshot', () => {
  const unit = (n: number, by = 1) => `public static class U${n} { public static int Run() => Lib.Calc.Add(${n}, ${by}) + Lib.Other.Name().Length; }\n`
  const repoFiles = {
    'Lib/Lib.csproj': project(),
    'Lib/Calc.cs': 'namespace Lib;\npublic static class Calc\n{\n    public static int Add(int a, int b)\n    {\n        return a + b;\n    }\n    public static int Twice(int a) { return Add(a, a); }\n}\n',
    'Lib/Other.cs': 'namespace Lib; public static class Other { public static string Name() => "other"; }\n',
    'App/App.csproj': project('<ProjectReference Include="../Lib/Lib.csproj" />'),
    ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`App/U${n}.cs`, unit(n)])),
  }

  it('reuses 9 of 10 files after one body edit in the leaf project and one in the library, and seals what a clean index does', async () => {
    const { repo, dataDir } = await indexedRepo(repoFiles)
    const leaf = await reindexed(repo, dataDir, 'App/U3.cs', unit(3, 2))
    expect(leaf.stdout).toContain('reused the facts of 9 of 10 files')
    expect(leaf.patched).toBe(true)
    const library = await reindexed(repo, dataDir, 'Lib/Other.cs', repoFiles['Lib/Other.cs'].replace('"other"', '"other!"'))
    expect(library.stdout).toContain('reused the facts of 9 of 10 files')
    expect(library.patched).toBe(true)
    // Add grows, so Twice moves; the body calls what it did not, and the callers in App keep their facts. Calc.cs now names Other, a type
    // only bodies name, which changes a unit of Calc.cs's own: it still patches (FR11966).
    const grown = await reindexed(repo, dataDir, 'Lib/Calc.cs', repoFiles['Lib/Calc.cs'].replace('return a + b;', 'var name = Other.Name();\n        return a + b + name.Length;'))
    expect(grown.stdout).toContain('reused the facts of 9 of 10 files')
    expect(grown.patched).toBe(true)
    expect(withSnapshot(dataDir, (db) => rows(db, 'calls').filter((r) => r.to === 'Lib.Other.Name').map((r) => r.from))).toContain('Lib.Calc.Add')
    // A signature re-analyses every file that names Calc, and the snapshot is patched (FR12122); Other.cs, which does not, keeps its facts (FR11962).
    const signature = await reindexed(repo, dataDir, 'Lib/Calc.cs', repoFiles['Lib/Calc.cs'].replace('int a, int b', 'long a, int b'))
    expect(signature.patched).toBe(true)
    expect(signature.stdout).toContain('reused the facts of 1 of 10 files')
  }, 120000)

  it('patches when the edited file had the bytes of another file (#842), to the snapshot a clean index seals', async () => {
    const twin = 'public static class Twin { public static int Run() { return System.Math.Abs(1); } }\n'
    const { repo, dataDir } = await indexedRepo({ 'A/A.csproj': project(), 'A/Twin.cs': twin, 'B/B.csproj': project(), 'B/Twin.cs': twin, 'B/Other.cs': 'public class Other { public int Run() => Twin.Run(); }\n' })
    const edited = await reindexed(repo, dataDir, 'A/Twin.cs', twin.replace('Abs(1)', 'Abs(100)'))
    expect(edited.stdout).toContain('reused the facts of 2 of 3 files')
    expect(edited.patched).toBe(true)
  }, 60000)
})

describe('FR11450 to FR11453 a private method only its own type can read re-analyses its own file and the files that write its name', () => {
  const tree: Record<string, string> = {
    'Lib/Lib.csproj': project(),
    'App/App.csproj': project('<ProjectReference Include="../Lib/Lib.csproj" />'),
    // Partial with no other part, and a region that ends before the closing brace, as nopCommerce writes its classes.
    'Lib/Calc.cs': 'namespace Lib;\npublic partial class Calc\n{\n    #region Methods\n    public int Add(int a, int b) => a + b;\n    #endregion\n}\n',
    'Lib/Box.cs': 'namespace Lib;\npublic partial class Box\n{\n    public int Open() => 1;\n}\n',
    'Lib/BoxMore.cs': 'namespace Lib;\npublic partial class Box { public int Close() => Open(); }\n',
    'App/Use.cs': 'using Lib;\nnamespace App;\npublic class Use { public int Run(Calc c) => c.Add(1, 2) + c.Mul(3); }\npublic static class Ext { public static int Mul(this Calc c, int a) => a; }\n',
    'App/Other.cs': 'namespace App;\npublic class Other { public int Go() => 1; }\n',
  }
  const before = analysed(tree)
  const append = (file: string, member: string) => tree[file]!.replace(/}\n$/, `    ${member}\n}\n`)
  const added = async (file: string, member: string) => {
    const was = await before, now = await analysed({ ...tree, [file]: append(file, member) })
    const others = [...now].filter(([p]) => p !== file)
    const again = others.filter(([p, a]) => a.key !== was.get(p)!.key).map(([p]) => p)
    const changed = others.filter(([p, a]) => a.facts !== was.get(p)!.facts).map(([p]) => p)
    expect(changed.filter((p) => !again.includes(p)), 'a replayed file would hold facts a cold index does not give').toEqual([])
    return { again, changed }
  }
  const all = (file: string) => Object.keys(tree).filter((p) => p.endsWith('.cs') && p !== file).sort()

  it('FR11450 a private method of a type with one part that no other file names keeps every other file', async () => {
    expect(await added('Lib/Calc.cs', 'private int Probe() { return 1; }')).toEqual({ again: [], changed: [] })
  })

  it('FR11451 a file that writes the name of a private method is analysed again, since the binder ignores accessibility', async () => {
    // `c.Mul(3)` bound the extension method; an instance method of that name, private or not, is bound first.
    expect(await added('Lib/Calc.cs', 'private int Mul(int a) => -a;')).toEqual({ again: ['App/Use.cs'], changed: ['App/Use.cs'] })
  })

  it('FR11452 a private method of a type with several parts, which its other parts read, re-analyses the project and the projects that reference it', async () => {
    expect((await added('Lib/Box.cs', 'private int Probe() { return 1; }')).again).toEqual(all('Lib/Box.cs'))
  })

  // Use.cs names Calc in a signature, so Calc.cs is left out of its project's unit and only Use.cs, which can bind it, is analysed again (FR12121).
  it.each<[string, string, string]>([
    ['a private protected method, which derived types read', 'Lib/Calc.cs', 'private protected int Probe() { return 1; }'],
    ['a private overload, which renumbers the methods of its name', 'Lib/Calc.cs', 'private int Add(long a, int b) => 0;'],
    ['a private constructor, which takes the place of the implicit one', 'Lib/Calc.cs', 'private Calc() { }'],
    ['a private method whose name a pattern or a framework convention binds', 'Lib/Calc.cs', 'private int Handle(Calc c) => 0;'],
  ])('FR11452 FR12121 %s re-analyses the files that can bind the type', async (_, file, member) => {
    expect((await added(file, member)).again).toEqual(['App/Use.cs'])
  })

  it('FR11450 an index after a private method reuses every other file, and after one in a partial type rebuilds, to the snapshot a clean index seals', async () => {
    const { repo, dataDir } = await indexedRepo(tree)
    const probe = await reindexed(repo, dataDir, 'Lib/Calc.cs', append('Lib/Calc.cs', 'private int Probe() { return 1; }'))
    expect(probe.stdout).toContain('reused the facts of 4 of 5 files')
    expect(probe.patched).toBe(true)
    const named = await reindexed(repo, dataDir, 'Lib/Calc.cs', append('Lib/Calc.cs', 'private int Probe() { return 1; }\n    private int Mul(int a) => -a;'))
    expect(named.stdout).toContain('reused the facts of 3 of 5 files')
    const partial = await reindexed(repo, dataDir, 'Lib/Box.cs', append('Lib/Box.cs', 'private int Probe() { return 1; }'))
    expect(partial.stdout).not.toContain('reused the facts')
  }, 120000)
})
