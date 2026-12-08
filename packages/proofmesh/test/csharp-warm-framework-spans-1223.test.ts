import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1223: a body edit that changes length shifts the spans of what follows it, so a rule that gathers across files compares what it
// gathered from the file without spans and keeps the framework stage. #1224: a whole stage's debug reason names the condition, the
// first file that met it and the rule. FR11780 to FR11782 are the trace; FR11783 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-fws-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns the first framework stage's files bound, of how many, and why it bound all. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const why = [...r.stderr.matchAll(/"message":"framework bound in all files: ([^"]*)"/g)].map((m) => m[1])
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { bound: bound[0], why: why[0] }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

const MEDIATR = [
  'namespace MediatR { public interface IRequest<out TResponse> { }',
  '  public interface IRequestHandler<in TRequest, TResponse> where TRequest : IRequest<TResponse> { System.Threading.Tasks.Task<TResponse> Handle(TRequest request, System.Threading.CancellationToken token); }',
  '  public interface ISender { System.Threading.Tasks.Task<TResponse> Send<TResponse>(IRequest<TResponse> request, System.Threading.CancellationToken token = default); } }',
  '',
].join('\n')
const sender = (n: number, id: number) => `using MediatR;\nnamespace App;\npublic class Sender${n} { private readonly ISender s; public Sender${n}(ISender s) => this.s = s; public System.Threading.Tasks.Task<int> Go() { return s.Send(new Ping(${id})); } }\n`
const gadget = (weight: string) => `namespace App;\npublic class Gadget { public int Weight() ${weight} }\npublic class Gizmo { public int Size() => 1; }\n`

/** A web project whose startup scans its assembly, so the scan gathers every class; and unrelated classes: 5 files. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-fws-repo-')
  write(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/App/Startup.cs', 'using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class Startup { public static void Configure(IServiceCollection services) { foreach (var t in typeof(Startup).Assembly.GetTypes()) { } } }\n')
  write(repo, 'src/App/Gadget.cs', gadget('{ return 2; }'))
  write(repo, 'src/App/Widget.cs', 'namespace App;\npublic class Widget { public int Size() => 1; }\n')
  write(repo, 'src/App/Clock.cs', 'namespace App;\npublic class Clock { public int Now() => 0; }\n')
  write(repo, 'src/App/Program.cs', 'namespace App;\npublic static class Program { public static void Run() { } }\n')
  return repo
}

describe('#1223 #1224 a warm C# framework stage compares gathered state without spans, and says why it ran whole', () => {
  it('FR11780 FR11781 a length-changing body edit above a gathered class keeps the stage; a whole stage names the file and the rule (FR11783)', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([5, 5])
    // FR11780 a statement added inside Weight() shifts Gizmo, which the scan finds: Gadget.cs and the scan's file, which every class of
    // the assembly it scans reads again with it (#1196), are read again.
    write(repo, 'src/App/Gadget.cs', gadget('{ var x = 1; return x + 1; }'))
    expect(same(warm, repo).bound).toEqual([2, 5])
    write(repo, 'src/App/Gadget.cs', gadget('{ return 2; }'))
    expect(same(warm, repo).bound).toEqual([2, 5])
    // FR11781 a migration added changes what EF migrations gathered, a rule that still gathers across files: the reason names the file and the rule.
    write(repo, 'src/App/AddSize.cs', 'namespace App;\npublic class MigrationBuilder { public void AddColumn(string name, string table) { } }\npublic class AddSize { protected void Up(MigrationBuilder migrationBuilder) { migrationBuilder.AddColumn(name: "size", table: "gizmos"); } }\n')
    const added = same(warm, repo)
    expect(added.bound).toEqual([6, 6])
    expect(added.why).toBe('a rule that gathers across files gathers from src/App/AddSize.cs what it did not (rule ef_migrations)')
  }, 600_000)

  it('FR11782 an edit that reaches more than half the files names the first file and the key that fanned out, with its rules', () => {
    const repo = tmpDir('pm-cs-fws-repo-')
    write(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'src/App/MediatR.cs', MEDIATR)
    write(repo, 'src/App/Ping.cs', 'using MediatR;\nnamespace App;\npublic record Ping(int Id) : IRequest<int>;\n')
    write(repo, 'src/App/PingHandler.cs', 'using MediatR;\nnamespace App;\npublic class PingHandler : IRequestHandler<Ping, int> { public System.Threading.Tasks.Task<int> Handle(Ping p, System.Threading.CancellationToken t) => System.Threading.Tasks.Task.FromResult(p.Id); }\n')
    for (const n of [1, 2, 3, 4]) write(repo, `src/App/Sender${n}.cs`, sender(n, 1))
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([7, 7])
    // A body edit in one sender reads again every file that handles or sends Ping.
    write(repo, 'src/App/Sender1.cs', sender(1, 2))
    const fanned = same(warm, repo)
    expect(fanned.bound).toEqual([7, 7])
    expect(fanned.why).toMatch(/^an edit reaches more than half the files \(\d of 7\), first src\/App\/\w+\.cs, through req src\/App\/Ping\.cs#class#App\.Ping#0 \(rule [^)]*\bmediatr\b[^)]*\)$/)
  }, 600_000)
})
