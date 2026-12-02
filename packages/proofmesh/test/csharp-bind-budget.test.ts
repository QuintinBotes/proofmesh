import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sha256 } from '../src/core/hash.js'
import { AdapterProcess } from '../src/indexer/adapter-host.js'
import { BUILT_IN } from '../src/indexer/languages.js'
import { tmpDir } from './helpers.js'

// FR8593 to FR8596: the C# adapter's parallel binding is bounded by its memory budget (#799).
const ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const DLL = BUILT_IN.find((a) => a.id === 'csharp')!.entry()!
const web = (items = '') => `<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup><ItemGroup>${items}</ItemGroup></Project>`

/** Two web projects whose framework rules read bound bodies: services that call through interfaces, controllers and DI registrations. */
function repository(): Record<string, string> {
  const files: Record<string, string> = {
    'Lib/Lib.csproj': web(),
    'App/App.csproj': web('<ProjectReference Include="../Lib/Lib.csproj" />'),
    'Lib/Repo.cs': 'namespace Lib;\npublic interface IRepo<T> { T Get(int id); }\npublic class Box { public int Size { get; set; } }\npublic class BoxRepo : IRepo<Box> { public Box Get(int id) => new Box { Size = id }; }\n',
    'App/Registration.cs': `namespace App;\npublic static class Registration\n{\n    public static IServiceCollection AddApp(this IServiceCollection s) { s.AddScoped<Lib.IRepo<Lib.Box>, Lib.BoxRepo>(); ${Array.from({ length: 12 }, (_, i) => `s.AddScoped<IS${i}, S${i}>();`).join(' ')} return s; }\n}\n`,
  }
  for (let i = 0; i < 12; i++) {
    const prev = i ? `IS${i - 1}` : 'Lib.IRepo<Lib.Box>'
    files[`App/S${i}.cs`] = `using Lib;
namespace App;
public interface IS${i} { int Value(int x); }
public class S${i}(${prev} prev) : IS${i}
{
    public int Value(int x) => ${i ? 'prev.Value(x + 1)' : 'prev.Get(x).Size'} + new List<int> { x }.Select(v => v * 2).Sum() + Missing${i}.Call(x);
}
[Microsoft.AspNetCore.Mvc.ApiController]
[Microsoft.AspNetCore.Mvc.Route("api/s${i}")]
public class S${i}Controller(IS${i} s) : Microsoft.AspNetCore.Mvc.ControllerBase
{
    [Microsoft.AspNetCore.Mvc.HttpGet("{id}")]
    public Microsoft.AspNetCore.Mvc.IActionResult Get(int id) => Ok(s.Value(id));
}
`
  }
  return files
}

/** A launcher for the adapter that sets runtime settings first, as a person's environment would. */
function wrapped(env: Record<string, string>): string {
  const file = path.join(tmpDir('pm-cs-wrap-'), 'adapter.sh')
  fs.writeFileSync(file, `#!/bin/sh\n${Object.entries(env).map(([k, v]) => `export ${k}=${v}\n`).join('')}exec dotnet "${DLL}"\n`, { mode: 0o755 })
  return file
}

/** Everything the adapter answers for the repository: the initialize result less its toolchain, the workspace facts and every file's facts. */
async function answers(entry: string, files: Record<string, string>): Promise<string> {
  const dir = tmpDir('pm-cs-bind-')
  for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text) }
  const list = Object.keys(files).sort().map((p) => ({ path: p, content_hash: sha256(files[p]!), language: p.endsWith('.cs') ? 'csharp' : 'csharp-config' }))
  const adapter = new AdapterProcess(entry, 120000)
  try {
    const init = await adapter.initialize({ protocol_version: '1.6', workspace: dir, repository_root: dir, analysis_mode: 'no_execution', files: list, config: { unit_fingerprints: true } })
    const workspace = await adapter.workspace()
    const analysed = await adapter.analyze(list.filter((f) => f.language === 'csharp').map((f) => f.path))
    return JSON.stringify({ units: init.units, external_inputs: init.external_inputs, workspace, analysed })
  } finally {
    await adapter.shutdown()
    fs.rmSync(dir, { recursive: true })
  }
}

describe('FR8593 FR8594 the C# adapter answers the same on any number of cores and under memory pressure', () => {
  it('one core, and a heap limit the bound models pass, give byte-identical answers to every core', async () => {
    const files = repository()
    const all = await answers(DLL, files)
    expect(all).toContain('"exposes"')
    expect(all).toContain('"injects"')
    // One core: every parallel step runs on one thread.
    expect(await answers(wrapped({ DOTNET_PROCESSOR_COUNT: '1' }), files)).toBe(all)
    // A 48 MB heap limit: the heap (about 30 MB at its peak here) passes half of it while the bodies are bound, so some files bind up front
    // on every core and the rest one at a time, and the rules read shared models for some files and bind their own for the others.
    expect(await answers(wrapped({ DOTNET_GCHeapHardLimit: '0x3000000' }), files)).toBe(all)
  }, 240000)
})

describe('FR8593 the C# adapter collects garbage blocking', () => {
  it('its runtime configuration turns background collection off', () => {
    const config = JSON.parse(fs.readFileSync(DLL.replace(/\.dll$/, '.runtimeconfig.json'), 'utf8'))
    expect(config.runtimeOptions.configProperties['System.GC.Concurrent']).toBe(false)
  })
})

describe('FR8595 operations.md records the bound', () => {
  it('names half the memory budget and what binding does past it', () => {
    const ops = fs.readFileSync(path.join(ROOT, 'docs', 'proofmesh', 'operations.md'), 'utf8')
    expect(ops).toMatch(/past half its memory budget/)
  })
})
