import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1196: a connected warm C# adapter's framework stage reads again only the files an edit reaches: the changed files, the files that bind
// against a declaration they changed, the files whose facts cite those, and the files that share a registration, request or framework
// symbol with them; it keeps the rest. A rule that gathers across files (an assembly scan here) runs the whole stage when what it gathered
// changes. Each index seals what a cold index seals. FR11587 to FR11594 and FR11596 are the trace; FR11595 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-fwd-')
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
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  expect(bound.slice(1).every(([n]) => n === 0)).toBe(true)
  return bound[0]
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

const MEDIATR = [
  'namespace MediatR { public interface IRequest<out TResponse> { }',
  '  public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { System.Threading.Tasks.Task<TResponse> Handle(TRequest request, System.Threading.CancellationToken token); }',
  '  public interface ISender { System.Threading.Tasks.Task<TResponse> Send<TResponse>(IRequest<TResponse> request, System.Threading.CancellationToken token = default); } }',
  '',
].join('\n')
const shop = (members = '', ctor = 'public Shop(IClock clock) { }') => `namespace App;\npublic interface IShop { int Total(); }\npublic class Shop : IShop { ${ctor} public int Total() => 1; ${members} }\npublic class OtherShop : IShop { public int Total() => 2; }\n`
const startup = (implementation: string, scan = '') => `using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class Startup { public static void Configure(IServiceCollection services) { services.AddScoped<IShop, ${implementation}>(); services.AddSingleton<IClock, Clock>(); ${scan} } }\n`
const message = (name: string) => `using MediatR;\nnamespace App;\npublic record ${name}(int Id) : IRequest<int>;\n`
const handler = (name: string) => `using MediatR;\nnamespace App;\npublic class PingHandler : IRequestHandler<${name}, int> { public System.Threading.Tasks.Task<int> Handle(${name} p, System.Threading.CancellationToken t) => System.Threading.Tasks.Task.FromResult(p.Id); }\n`
const sender = (name: string) => `using MediatR;\nnamespace App;\npublic class Sender { private readonly ISender s; public Sender(ISender s) => this.s = s; public System.Threading.Tasks.Task<int> Go() => s.Send(new ${name}(1)); }\n`
const controller = (route: string) => `using Microsoft.AspNetCore.Mvc;\nnamespace App;\n[Route("${route}")]\npublic class OrdersController : ControllerBase { [HttpGet("{id}")] public int Get(int id) => id; }\n`

/** A web project with DI registrations, a MediatR handler and its sender, a controller, and unrelated classes: 12 files. */
const repoWith = (scan = '') => {
  const repo = tmpDir('pm-cs-fwd-repo-')
  write(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/App/MediatR.cs', MEDIATR)
  write(repo, 'src/App/Clock.cs', 'namespace App;\npublic interface IClock { int Now(); }\npublic class Clock : IClock { public int Now() => 0; }\n')
  write(repo, 'src/App/Shop.cs', shop())
  write(repo, 'src/App/Startup.cs', startup('Shop', scan))
  write(repo, 'src/App/Ping.cs', message('Ping'))
  write(repo, 'src/App/PingHandler.cs', handler('Ping'))
  write(repo, 'src/App/Sender.cs', sender('Ping'))
  write(repo, 'src/App/Orders.cs', controller('api/orders'))
  write(repo, 'src/App/Audit.cs', 'using MediatR;\nnamespace App;\npublic record Audit(int Id) : IRequest<int>;\npublic class AuditHandler : IRequestHandler<Audit, int> { public System.Threading.Tasks.Task<int> Handle(Audit a, System.Threading.CancellationToken t) => System.Threading.Tasks.Task.FromResult(a.Id); }\n')
  write(repo, 'src/App/Widget.cs', 'namespace App;\npublic class Widget { public int Size() => 1; }\n')
  write(repo, 'src/App/Gadget.cs', 'namespace App;\npublic class Gadget { public int Weight() => 2; }\n')
  write(repo, 'src/App/Program.cs', 'namespace App;\npublic static class Program { public static void Run() { } }\n')
  return repo
}

describe('#1196 a warm C# adapter reads again only the files a framework fact depends on', () => {
  it('FR11587 FR11588 FR11589 FR11590 FR11591 FR11592 a registration, an implementation, a renamed message, a route and a new method (FR11594 FR11595)', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo)).toEqual([12, 12])
    expect(started.size).toBe(1)
    // FR11588 a registration names another implementation: the registration's file alone is read again; the new implementation's constructor is read from its declaration.
    write(repo, 'src/App/Startup.cs', startup('OtherShop'))
    expect(same(warm, repo)).toEqual([1, 12])
    write(repo, 'src/App/Startup.cs', startup('Shop'))
    expect(same(warm, repo)).toEqual([1, 12])
    // FR11589 the implementation a registration constructs changes its constructor: its file and the registration's (which names it) are read again.
    write(repo, 'src/App/Shop.cs', shop('', 'public Shop() { }'))
    expect(same(warm, repo)).toEqual([2, 12])
    // FR11590 a handled message renamed in its file, its handler's and its sender's: those three are read again, and the two files that write
    // the name of the handler's Handle, whose declaration names the message (the interface and the other handler); no other file.
    for (const [file, text] of [['Ping.cs', message('Pong')], ['PingHandler.cs', handler('Pong')], ['Sender.cs', sender('Pong')]] as const) write(repo, `src/App/${file}`, text)
    expect(same(warm, repo)).toEqual([5, 12])
    // FR11591 a controller's route attribute changed: the controller's file alone is read again.
    write(repo, 'src/App/Orders.cs', controller('api/purchases'))
    expect(same(warm, repo)).toEqual([1, 12])
    // FR11592 a public method added to a class a registration names: its file and the registration's are read again.
    write(repo, 'src/App/Shop.cs', shop('public int Extra() => 3;', 'public Shop() { }'))
    expect(same(warm, repo)).toEqual([2, 12])
    expect(started.size).toBe(1)
  }, 600_000)

  it('FR11596 a declaration changed in one project does not reach the same names in a project that does not reference it', () => {
    const repo = repoWith()
    write(repo, 'src/Other/Other.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    for (const [file, text] of [['Clock.cs', 'namespace App;\npublic interface IClock { int Now(); }\npublic class Clock : IClock { public int Now() => 0; }\n'], ['Shop.cs', shop()], ['Startup.cs', startup('Shop')]] as const) write(repo, `src/Other/${file}`, text.replace('namespace App;', 'namespace Other;'))
    const warm = fresh(repo)
    expect(same(warm, repo)).toEqual([15, 15])
    // App's Shop gains a method: App's Shop and Startup are read again, not Other's, which write the same names.
    write(repo, 'src/App/Shop.cs', shop('public int Extra() => 3;'))
    expect(same(warm, repo)).toEqual([2, 15])
  }, 600_000)

  it('FR11593 an assembly scan is read again with a class declared beside it or edited, not the whole stage (#1196 FR12082)', () => {
    const repo = repoWith('foreach (var t in typeof(Startup).Assembly.GetTypes()) { }')
    const warm = fresh(repo)
    expect(same(warm, repo)).toEqual([12, 12])
    // A class declared beside the scan: its file and the scan's file.
    write(repo, 'src/App/Widget.cs', 'namespace App;\npublic class Widget { public int Size() => 1; }\npublic class Sprocket { }\n')
    expect(same(warm, repo)).toEqual([2, 12])
    // A body edit: the edited file and the scan's file, which every class of the assembly it scans reads again with it.
    write(repo, 'src/App/Gadget.cs', 'namespace App;\npublic class Gadget { public int Weight() => 3; }\n')
    expect(same(warm, repo)).toEqual([2, 12])
  }, 600_000)
})
