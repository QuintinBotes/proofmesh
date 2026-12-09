import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1196: conventional routes and assembly scans relate each action's routes and each class's scan matches to the action's or the class's
// file. That file reads the conventional routes, or the scans of its assembly, again with it; a route or scan whose meaning changed reads
// every action, or every class of the assemblies it scans, again. So a warm C# adapter's framework stage reads again only the files an
// edit reaches, not every file. Each index seals what a cold index seals. FR12080 to FR12084 are the trace; FR12085 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-rs-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns how many files the warm framework stage bound, of how many, why it bound all, and the dump. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const why = /"message":"framework bound in all files: ([^"]+)"/.exec(r.stderr)?.[1]
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  const d = dump(warm, w)
  expect(d).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { bound: bound[0], why, dump: d }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const edit = (repo: string, p: string, from: string, to: string) => {
  const text = fs.readFileSync(path.join(repo, p), 'utf8')
  expect(text).toContain(from)
  fs.writeFileSync(path.join(repo, p), text.split(from).join(to))
}
const count = (d: string, re: RegExp) => d.match(re)?.length ?? 0
const CONVENTIONAL = /\\"rule\\":\\"conventional_route\\"/g
const MATCHES = /\\"rule\\":\\"assembly_scan_match\\"/g

const program = (template: string) => `using Microsoft.AspNetCore.Builder;\nvar app = WebApplication.CreateBuilder(args).Build();\napp.MapControllerRoute("default", "${template}");\napp.Run();\n`
const controller = (name: string, body: string) => `using Microsoft.AspNetCore.Mvc;\nnamespace Acme;\npublic class ${name}Controller : Controller { public string Index() => "${body}"; }\n`
const handler = (name: string, body = '1') => `namespace Acme;\npublic class ${name} : IAcmeHandler { public int Run() => ${body}; }\n`
const setup = (to: string) => `using Microsoft.Extensions.DependencyInjection;\nnamespace Acme;\npublic static class Setup\n{\n  public static void Configure(IServiceCollection services) => services.Scan(s => s.FromAssemblyOf<Marker>().AddClasses(c => c.AssignableTo<${to}>()).AsImplementedInterfaces());\n}\n`

/** One web project: a conventional route, three controllers it routes, one attribute-routed controller, a Scrutor scan, two handlers it finds and plain classes. */
const acme = () => {
  const repo = tmpDir('pm-cs-rs-repo-')
  write(repo, 'src/Acme/Acme.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/Acme/Program.cs', program('{controller}/{action}'))
  for (const name of ['Home', 'Orders', 'Invoices']) write(repo, `src/Acme/${name}Controller.cs`, controller(name, name))
  write(repo, 'src/Acme/PingController.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace Acme;\npublic class PingController : Controller { [HttpGet("ping")] public string Ping() => "pong"; }\n')
  write(repo, 'src/Acme/Contracts.cs', 'namespace Acme;\npublic interface IAcmeHandler { int Run(); }\npublic interface IAcmeJob { }\npublic sealed class Marker { }\n')
  write(repo, 'src/Acme/Setup.cs', setup('IAcmeHandler'))
  for (const name of ['AlphaHandler', 'BetaHandler']) write(repo, `src/Acme/${name}.cs`, handler(name))
  for (const name of ['Widget', 'Gadget', 'Gizmo', 'Sprocket', 'Lever', 'Crank', 'Pulley', 'Spring']) write(repo, `src/Acme/${name}.cs`, `namespace Acme;\npublic class ${name} { public int Size() => 1; }\n`)
  return repo
}

describe('#1196 a warm C# adapter reads again only what a conventional route or assembly scan edit reaches', () => {
  it('FR12080 FR12081 a controller edit and a route template edit in a conventionally routed app', () => {
    const repo = acme()
    const warm = fresh(repo)
    const first = same(warm, repo)
    const total = first.bound![1]!
    expect(first.bound).toEqual([total, total])
    expect(count(first.dump, CONVENTIONAL)).toBe(3)
    expect(first.dump).toContain('ANY Home/Index')
    // FR12080 a body edit in a conventionally routed controller: the controller and the file that maps the route; not the scan's
    // file, whose matches of the controller the body edit leaves as they were (FR12200).
    edit(repo, 'src/Acme/HomeController.cs', '"Home"', '"Home2"')
    const body = same(warm, repo)
    expect(body.why).toBeUndefined()
    expect(body.bound).toEqual([2, total])
    // FR12081 the route template: the route's file, every action it routes and the scan's file, not the attribute-routed controller or plain classes.
    write(repo, 'src/Acme/Program.cs', program('app/{controller}/{action}'))
    const template = same(warm, repo)
    expect(template.why).toBeUndefined()
    expect(template.bound).toEqual([5, total])
    expect(template.dump).toContain('ANY app/Home/Index')
    expect(template.dump).not.toContain('ANY Home/Index')
    // A controller added under the route: it, the route's file and the scan's file.
    write(repo, 'src/Acme/ReportsController.cs', controller('Reports', 'Reports'))
    const added = same(warm, repo)
    expect(added.dump).toContain('ANY app/Reports/Index')
    expect(added.bound).toEqual([3, total + 1])
    // The route removed: every action it routed is read again, and none is routed.
    write(repo, 'src/Acme/Program.cs', 'var app = 1;\n')
    const gone = same(warm, repo)
    expect(gone.why).toBeUndefined()
    expect(count(gone.dump, CONVENTIONAL)).toBe(0)
  }, 600_000)

  it('FR12082 FR12083 FR12084 a scanned class added, removed and edited, and the scan filter changed', () => {
    const repo = acme()
    const warm = fresh(repo)
    const first = same(warm, repo)
    const total = first.bound![1]!
    expect(count(first.dump, MATCHES)).toBe(2)
    // FR12082 a class the scan finds, added: the new file and the scan's file.
    write(repo, 'src/Acme/GammaHandler.cs', handler('GammaHandler'))
    const added = same(warm, repo)
    expect(added.why).toBeUndefined()
    expect(added.bound).toEqual([2, total + 1])
    expect(count(added.dump, MATCHES)).toBe(3)
    // FR12083 removed again: the scan's file alone, with the removed file read as empty.
    fs.rmSync(path.join(repo, 'src/Acme/GammaHandler.cs'))
    const removed = same(warm, repo)
    expect(removed.why).toBeUndefined()
    expect(removed.bound).toEqual([1, total])
    expect(count(removed.dump, MATCHES)).toBe(2)
    // FR12084 a body edit in a class the scan finds: the class alone, which keeps its match (FR12200).
    write(repo, 'src/Acme/AlphaHandler.cs', handler('AlphaHandler', '2'))
    const body = same(warm, repo)
    expect(body.why).toBeUndefined()
    expect(body.bound).toEqual([1, total])
    // A class that stops matching: it and the scan's file.
    write(repo, 'src/Acme/BetaHandler.cs', 'namespace Acme;\npublic class BetaHandler : IAcmeJob { public int Run() => 1; }\n')
    const unmatched = same(warm, repo)
    expect(unmatched.bound).toEqual([2, total])
    expect(count(unmatched.dump, MATCHES)).toBe(1)
    // The scan's filter: every class of the assembly it scans is read again.
    write(repo, 'src/Acme/Setup.cs', setup('IAcmeJob'))
    const filter = same(warm, repo)
    expect(count(filter.dump, MATCHES)).toBe(1)
    expect(filter.dump).toContain('assignable to IAcmeJob')
  }, 600_000)
})
