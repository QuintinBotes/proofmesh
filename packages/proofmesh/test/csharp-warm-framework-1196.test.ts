import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1196: a connected warm C# adapter reads again only the files an edit reaches and keeps the rest of its framework stage: a body edit reads
// its file; a cited file, a changed declaration or a new registration reads the files that depend on it (csharp-warm-framework-deps-1196);
// a project file runs the whole stage. It seals what a cold index seals. FR11540 to FR11545 are the trace; FR11546 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-fw-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns how many files the warm adapter's first framework stage bound, of how many. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(w).toBe(c)
  expect(dump(warm, w)).toBe(dump(cold, c))
  // When framework facts change the index loads the adapter a second time; that load finds nothing changed and keeps the stage.
  expect(bound.slice(1).every(([n]) => n === 0)).toBe(true)
  return bound[0]
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const project = (extra = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework>${extra}</PropertyGroup></Project>\n`

describe('#1196 a warm C# adapter binds framework rules for the files an edit needs', () => {
  it('FR11540 FR11541 FR11542 FR11543 FR11544 FR11545 a body edit, a registration changed, a handled message renamed, a project file changed', () => {
    const repo = tmpDir('pm-cs-fw-repo-')
    write(repo, 'src/App/App.csproj', project())
    write(repo, 'src/App/StandIns.cs', [
      'namespace Microsoft.Extensions.DependencyInjection { public interface IServiceCollection { }',
      '  public static class ServiceCollectionServiceExtensions { public static IServiceCollection AddScoped<TService, TImplementation>(this IServiceCollection s) where TService : class where TImplementation : class, TService => s; } }',
      'namespace MediatR { public interface IRequest<out TResponse> { }',
      '  public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { System.Threading.Tasks.Task<TResponse> Handle(TRequest request, System.Threading.CancellationToken token); } }',
      '',
    ].join('\n'))
    const widget = (size: string, add = '') => `using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic class Widget { public int Size() => ${size}; public void Add(IServiceCollection s) { ${add} } }\n`
    write(repo, 'src/App/Widget.cs', widget('1'))
    write(repo, 'src/App/Shop.cs', 'namespace App;\npublic interface IShop { int Total(); }\npublic class Shop : IShop { public int Total() => new Widget().Size(); }\npublic class OtherShop : IShop { public int Total() => 2; }\n')
    write(repo, 'src/App/Startup.cs', 'using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class Startup { public static void Configure(IServiceCollection services) { services.AddScoped<IShop, Shop>(); } }\n')
    write(repo, 'src/App/Ping.cs', 'using MediatR;\nnamespace App;\npublic record Ping(int Id) : IRequest<int>;\n')
    write(repo, 'src/App/PingHandler.cs', 'using MediatR;\nnamespace App;\npublic class PingHandler : IRequestHandler<Ping, int> { public System.Threading.Tasks.Task<int> Handle(Ping p, System.Threading.CancellationToken t) => System.Threading.Tasks.Task.FromResult(p.Id); }\n')
    const warm = fresh(repo)
    expect(same(warm, repo)).toEqual([6, 6])
    expect(started.size).toBe(1)
    // FR11540 a body edit in a file no framework fact cites: only that file is read by the rules, and the rest of the stage is kept.
    write(repo, 'src/App/Widget.cs', widget('1 + 1'))
    expect(same(warm, repo)).toEqual([1, 6])
    // FR11541 a registration whose implementation type changes: its file is cited by a fact, so it is read again, and only it (#1196, FR11587).
    write(repo, 'src/App/Startup.cs', 'using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class Startup { public static void Configure(IServiceCollection services) { services.AddScoped<IShop, OtherShop>(); } }\n')
    expect(same(warm, repo)).toEqual([1, 6])
    // FR11542 a handled message type renamed: the two files and the stand-in that writes Handle, which the handler's declaration reaches, are read again.
    write(repo, 'src/App/Ping.cs', 'using MediatR;\nnamespace App;\npublic record Pong(int Id) : IRequest<int>;\n')
    write(repo, 'src/App/PingHandler.cs', 'using MediatR;\nnamespace App;\npublic class PingHandler : IRequestHandler<Pong, int> { public System.Threading.Tasks.Task<int> Handle(Pong p, System.Threading.CancellationToken t) => System.Threading.Tasks.Task.FromResult(p.Id); }\n')
    expect(same(warm, repo)).toEqual([3, 6])
    // FR11543 a project file changed: what shapes the projects changed, so the whole stage runs.
    write(repo, 'src/App/App.csproj', project('<RootNamespace>App</RootNamespace>'))
    expect(same(warm, repo)).toEqual([6, 6])
    // FR11544 a body edit that adds a registration: the rules read the file differently, so it is read again with any file that constructs the same implementation (none here).
    write(repo, 'src/App/Widget.cs', widget('1 + 1', 's.AddScoped<IShop, Shop>();'))
    expect(same(warm, repo)).toEqual([1, 6])
    expect(started.size).toBe(1)
  }, 600_000)
})
