import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUILT_IN } from '../src/indexer/languages.js'
import { cli, indexedDataDir, rows, tmpDir, withSnapshot } from './helpers.js'

// FR8340 to FR8345: a large C# monorepo indexes in minutes (#627). FR8345: the behaviours here are traced and have a changelog line.
const ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const web = (items = '') => `<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup><ItemGroup>${items}</ItemGroup></Project>`

/** Two web projects: services that call through interfaces and across projects, closed generics, a name that does not bind, a controller and DI registrations. */
function repository(): string {
  const repo = tmpDir('pm-cs-par-')
  const files: Record<string, string> = {
    'Lib/Lib.csproj': web(),
    'App/App.csproj': web('<ProjectReference Include="../Lib/Lib.csproj" />'),
    'Lib/Repo.cs': 'namespace Lib;\npublic interface IRepo<T> { T Get(int id); }\npublic class Box { public int Size { get; set; } }\npublic class BoxRepo : IRepo<Box> { public Box Get(int id) => new Box { Size = id }; }\n',
    'App/Registration.cs': `namespace App;\npublic static class Registration\n{\n    public static IServiceCollection AddApp(this IServiceCollection s) { s.AddScoped<Lib.IRepo<Lib.Box>, Lib.BoxRepo>(); ${Array.from({ length: 8 }, (_, i) => `s.AddScoped<IS${i}, S${i}>();`).join(' ')} return s; }\n}\n`,
  }
  for (let i = 0; i < 8; i++) {
    const prev = i ? `IS${i - 1}` : 'Lib.IRepo<Lib.Box>'
    files[`App/S${i}.cs`] = `using Lib;
namespace App;
public interface IS${i} { int Value(int x); }
public class S${i} : IS${i}
{
    private readonly ${prev} _prev;
    public S${i}(${prev} prev) { _prev = prev; }
    public int Value(int x) => ${i ? '_prev.Value(x + 1)' : '_prev.Get(x).Size'} + new List<int> { x }.Select(v => v * 2).Sum() + Missing${i}.Call(x);
}
[Microsoft.AspNetCore.Mvc.ApiController]
[Microsoft.AspNetCore.Mvc.Route("api/s${i}")]
public class S${i}Controller : Microsoft.AspNetCore.Mvc.ControllerBase
{
    private readonly IS${i} _s;
    public S${i}Controller(IS${i} s) { _s = s; }
    [Microsoft.AspNetCore.Mvc.HttpGet("{id}")]
    public Microsoft.AspNetCore.Mvc.IActionResult Get(int id) => Ok(_s.Value(id));
}
`
  }
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
    fs.writeFileSync(path.join(repo, rel), text)
  }
  return repo
}

const dump = (dataDir: string, snapshotId: string) => {
  const r = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

async function indexedWithChunk(repo: string, chunk: string | undefined) {
  const before = process.env.PROOFMESH_ANALYZE_CHUNK
  if (chunk === undefined) delete process.env.PROOFMESH_ANALYZE_CHUNK
  else process.env.PROOFMESH_ANALYZE_CHUNK = chunk
  try { return await indexedDataDir(repo) } finally {
    if (before === undefined) delete process.env.PROOFMESH_ANALYZE_CHUNK
    else process.env.PROOFMESH_ANALYZE_CHUNK = before
  }
}

describe('FR8340 FR8341 FR8342 C# files are bound on every core, and the snapshot does not depend on it', () => {
  it('FR8340 FR8342 a request of every file and requests of one file give byte-identical snapshots', async () => {
    const repo = repository()
    const whole = await indexedWithChunk(repo, undefined)
    const single = await indexedWithChunk(repo, '1')
    expect(dump(whole.dataDir, whole.snapshotId)).toBe(dump(single.dataDir, single.snapshotId))
    withSnapshot(whole.dataDir, (db) => {
      // The facts the parallel steps produce are there: calls through the interfaces, the unbound name, the routes and the injections.
      const calls = rows(db, 'calls')
      expect(calls.filter((r) => r.path === 'App/S3.cs' && r.resolution === 'resolved' && r.to?.endsWith('IS2.Value'))).toHaveLength(1)
      expect(calls.find((r) => r.path === 'App/S5.cs' && r.resolution === 'unresolved')?.detail).toMatchObject({ callee: 'Call', compiler: expect.stringMatching(/^CS0103: /) })
      expect(rows(db, 'exposes').filter((r) => r.path.startsWith('App/S'))).toHaveLength(8)
      // The container constructs the services it registers, so each is injected the one before; controllers are not registered.
      expect(rows(db, 'injects').map((r) => `${r.from} ${r.to}`)).toEqual(['App.S0 Lib.IRepo<T>', 'App.S1 App.IS0', 'App.S2 App.IS1', 'App.S3 App.IS2', 'App.S4 App.IS3', 'App.S5 App.IS4', 'App.S6 App.IS5', 'App.S7 App.IS6'])
    })
  }, 240000)

  it('FR8341 a C# analyze request carries 100 files', () => {
    expect(BUILT_IN.find((s) => s.id === 'csharp')!.chunk).toBe(100)
  })
})

describe('FR8343 the terrain layout after publishing says it is running', () => {
  it('FR8343 index prints a terrain line on stderr after the last phase', () => {
    const repo = tmpDir('pm-cs-ter-'), dataDir = tmpDir()
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1\n')
    cli(['--data-dir', dataDir, 'init']); cli(['--data-dir', dataDir, 'repo', 'add', repo])
    const r = cli(['--data-dir', dataDir, 'index', repo])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toMatch(/^\[\d+s\] terrain: laying out the Observatory view of the published snapshot$/m)
  }, 120000)
})

describe('FR8344 the synthetic large C# benchmark has the shape of a service codebase and a published target', () => {
  it('FR8344 it writes services, controllers and registrations, and operations.md gives its cold time and the 15-minute target', () => {
    const script = fs.readFileSync(path.join(ROOT, 'bench', 'graph-bench', 'synthetic-large.mjs'), 'utf8')
    for (const shape of ['Microsoft.NET.Sdk.Web', 'ControllerBase', 'services.AddScoped<IS']) expect(script).toContain(shape)
    const ops = fs.readFileSync(path.join(ROOT, 'docs', 'proofmesh', 'operations.md'), 'utf8')
    expect(ops).toMatch(/target of 15 minutes for 29,000 files on 8 cores/)
  })
})
