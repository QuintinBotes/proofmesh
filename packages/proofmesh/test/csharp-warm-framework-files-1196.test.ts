import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1196: a connected warm C# adapter's framework stage reads again only the files an edit reaches, for edits to files that framework facts
// cite (a registration, a handled message, a handler), and now for a .cs file added or removed, which is read against an empty file; the
// files after it in its project keep their facts in a cold run's order. A file added that declares an extension method reaches the files
// that call it. A Razor file or a global using added still runs the whole stage. Each index seals what a cold index seals. FR11900 to
// FR11905 are the trace; FR11906 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-fwf-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns how many files the warm framework stage bound, of how many, and why it bound all. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const why = /"message":"framework bound in all files: ([^"]+)"/.exec(r.stderr)?.[1]
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { bound: bound[0], why }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

const MEDIATR = [
  'namespace MediatR { public interface IRequest<out TResponse> { }',
  '  public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { System.Threading.Tasks.Task<TResponse> Handle(TRequest request, System.Threading.CancellationToken token); }',
  '  public interface ISender { System.Threading.Tasks.Task<TResponse> Send<TResponse>(IRequest<TResponse> request, System.Threading.CancellationToken token = default); } }',
  '',
].join('\n')
const startup = (implementation: string, extra = '') => `using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class Startup { public static void Configure(IServiceCollection services) { services.AddScoped<IShop, ${implementation}>(); services.AddSingleton<IClock, Clock>(); ${extra} } }\n`
const message = (name: string) => `using MediatR;\nnamespace App;\npublic record ${name}(int Id) : IRequest<int>;\n`
const handler = (name: string, result = 'p.Id', type = 'PingHandler') => `using MediatR;\nnamespace App;\npublic class ${type} : IRequestHandler<${name}, int> { public System.Threading.Tasks.Task<int> Handle(${name} p, System.Threading.CancellationToken t) => System.Threading.Tasks.Task.FromResult(${result}); }\n`
const sender = (name: string) => `using MediatR;\nnamespace App;\npublic class Sender { private readonly ISender s; public Sender(ISender s) => this.s = s; public System.Threading.Tasks.Task<int> Go() => s.Send(new ${name}(1)); }\n`

/** A web project with DI registrations, a MediatR handler and its sender, a controller, and unrelated classes: 11 C# files. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-fwf-repo-')
  write(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/App/MediatR.cs', MEDIATR)
  write(repo, 'src/App/Clock.cs', 'namespace App;\npublic interface IClock { int Now(); }\npublic class Clock : IClock { public int Now() => 0; }\n')
  write(repo, 'src/App/Shop.cs', 'namespace App;\npublic interface IShop { int Total(); }\npublic class Shop : IShop { public Shop(IClock clock) { } public int Total() => 1; }\npublic class OtherShop : IShop { public int Total() => 2; }\n')
  write(repo, 'src/App/Startup.cs', startup('Shop'))
  write(repo, 'src/App/Ping.cs', message('Ping'))
  write(repo, 'src/App/PingHandler.cs', handler('Ping'))
  write(repo, 'src/App/Sender.cs', sender('Ping'))
  write(repo, 'src/App/Orders.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace App;\n[Route("api/orders")]\npublic class OrdersController : ControllerBase { [HttpGet("{id}")] public int Get(int id) => id; }\n')
  for (const name of ['Widget', 'Gadget', 'Program']) write(repo, `src/App/${name}.cs`, `namespace App;\npublic class ${name} { public int Size() => 1; }\n`)
  return repo
}

describe('#1196 a warm C# adapter reads again only what an edit to a cited file, or a file added or removed, reaches', () => {
  it('FR11900 FR11901 FR11902 a registration switched to another implementation, a handled message renamed and a handler body edited', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([11, 11])
    // FR11900 the registration's file alone is read again.
    write(repo, 'src/App/Startup.cs', startup('OtherShop'))
    expect(same(warm, repo).bound).toEqual([1, 11])
    // FR11901 the message, its handler and its sender, and the two files that write the name of the handler's Handle (the interface, the handler).
    for (const [file, text] of [['Ping.cs', message('Pong')], ['PingHandler.cs', handler('Pong')], ['Sender.cs', sender('Pong')]] as const) write(repo, `src/App/${file}`, text)
    expect(same(warm, repo).bound).toEqual([4, 11])
    // FR11902 the handler's body: the handler's file, and the sender's, which shares its request.
    write(repo, 'src/App/PingHandler.cs', handler('Pong', 'p.Id + 1'))
    expect(same(warm, repo).bound).toEqual([2, 11])
  }, 600_000)

  it('FR11903 FR11904 a file added before every other file of its project, and removed, reads only what it reaches', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([11, 11])
    // FR11903 a second handler of Ping, in a file that sorts first: it and the files that share the request are read; every other file keeps its facts.
    write(repo, 'src/App/Aaa.cs', handler('Ping', 'p.Id * 2', 'AuditPing'))
    const added = same(warm, repo).bound!
    expect(added[1]).toBe(12)
    expect(added[0]).toBeLessThan(12)
    // A message and its handler in a new file reach no other file.
    write(repo, 'src/App/Zed.cs', `${message('Zed')}public class ZedHandler : IRequestHandler<Zed, int> { public System.Threading.Tasks.Task<int> Handle(Zed z, System.Threading.CancellationToken t) => System.Threading.Tasks.Task.FromResult(z.Id); }\n`)
    expect(same(warm, repo).bound![1]).toBe(13)
    // FR11904 removing them reads the files that shared the request; the rest keep their facts.
    fs.rmSync(path.join(repo, 'src/App/Aaa.cs'))
    const removed = same(warm, repo).bound!
    expect(removed[1]).toBe(12)
    expect(removed[0]).toBeLessThan(12)
    fs.rmSync(path.join(repo, 'src/App/Zed.cs'))
    expect(same(warm, repo).bound).toEqual([0, 11])
  }, 600_000)

  it('FR11905 a file added that declares an extension method a file calls reads that file again; a Razor file or a global using added runs the whole stage', () => {
    const repo = repoWith()
    write(repo, 'src/App/Startup.cs', startup('Shop', 'services.AddPair<Gadget, Gadget>();'))
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([11, 11])
    write(repo, 'src/App/GadgetServices.cs', 'using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class GadgetServices { public static IServiceCollection AddPair<TS, TI>(this IServiceCollection s) where TS : class where TI : class, TS => s.AddScoped<TS, TI>(); }\n')
    const facade = same(warm, repo).bound!
    expect(facade[1]).toBe(12)
    expect(facade[0]).toBeGreaterThanOrEqual(2)
    expect(facade[0]).toBeLessThan(12)
    write(repo, 'src/App/Usings.cs', 'global using System.Linq;\n')
    expect(same(warm, repo)).toEqual({ bound: [13, 13], why: 'a declaration other files bind without writing its name changed' })
    write(repo, 'src/App/Pages/Index.cshtml', '@page\n<h1>Hi</h1>\n')
    const razor = same(warm, repo).bound!
    expect(razor[0]).toBe(razor[1])
  }, 600_000)
})
