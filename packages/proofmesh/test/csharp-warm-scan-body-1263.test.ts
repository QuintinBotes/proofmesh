import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1263: a method-body edit to a class an assembly scan finds leaves its matches as they were, so a warm C# adapter keeps them and does
// not bind the files that scan its assembly again; it still reads them when one of them is read again anyway or the file's own scan
// sites move. Each index seals what a cold index seals. FR12200 to FR12202 are the trace; FR12203 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-sb-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns how many files the warm framework stage bound, the extra ones it logged, and the dump. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])[0]
  const also = [...r.stderr.matchAll(/"message":"framework also bound ([^"]+)"/g)].map((m) => m[1]!)
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  const d = dump(warm, w)
  expect(d).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { bound, also, why: /"message":"framework bound in all files: ([^"]+)"/.exec(r.stderr)?.[1], dump: d }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const MATCHES = /\\"rule\\":\\"assembly_scan_match\\"/g
const count = (d: string) => d.match(MATCHES)?.length ?? 0

const handler = (name: string, body = '1', before = '') => `namespace Acme;\n${before}public class ${name} : IAcmeHandler { public int Run() => ${body}; }\n`
const setup = (to: string) => `using Microsoft.Extensions.DependencyInjection;\nnamespace Acme;\npublic static class Setup\n{\n  public static void Configure(IServiceCollection services) => services.Scan(s => s.FromAssemblyOf<Marker>().AddClasses(c => c.AssignableTo<${to}>()).AsImplementedInterfaces());\n}\n`

const FIRST = (n: string) => `public class First { public int N() => ${n}; }\n`

/** Project Acme.Core scans its own assembly twice (Scrutor and reflection); Acme.Web references it and scans it a third time. */
const acme = () => {
  const repo = tmpDir('pm-cs-sb-repo-')
  write(repo, 'src/Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/Core/Contracts.cs', 'namespace Acme;\npublic interface IAcmeHandler { int Run(); }\npublic interface IAcmeJob { }\npublic sealed class Marker { }\n')
  write(repo, 'src/Core/Setup.cs', setup('IAcmeHandler'))
  write(repo, 'src/Core/Registry.cs', 'using System.Linq;\nnamespace Acme;\npublic static class Registry\n{\n  public static int Count() => typeof(Marker).Assembly.GetTypes().Where(t => typeof(IAcmeHandler).IsAssignableFrom(t)).Count();\n}\n')
  write(repo, 'src/Core/AlphaHandler.cs', handler('AlphaHandler'))
  write(repo, 'src/Core/BetaHandler.cs', handler('BetaHandler', '1', FIRST('0')))
  for (const name of ['Widget', 'Gadget', 'Gizmo', 'Sprocket', 'Lever', 'Crank']) write(repo, `src/Core/${name}.cs`, `namespace Acme;\npublic class ${name} { public int Size() => 1; }\n`)
  write(repo, 'src/Web/Acme.Web.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Core/Acme.Core.csproj" /></ItemGroup></Project>\n')
  write(repo, 'src/Web/Startup.cs', 'using System.Linq;\nnamespace Acme.Web;\npublic static class Startup\n{\n  public static int Handlers() => typeof(Acme.Marker).Assembly.GetTypes().Count(t => t.Name.EndsWith("Handler"));\n}\n')
  return repo
}

describe('#1263 a body edit to a scanned class does not bind the files that scan its assembly', () => {
  it('FR12200 FR12201 FR12202 keeps the class matches, and reads the scans again when one is read anyway or the sites move', () => {
    const repo = acme()
    const warm = fresh(repo)
    const first = same(warm, repo)
    const total = first.bound![1]!
    expect(first.bound).toEqual([total, total])
    // Two handlers, each matched by the Scrutor scan, the reflection scan and the other project's scan.
    expect(count(first.dump)).toBe(6)
    // FR12200 a method-body edit in a scanned class binds that file alone and keeps its three matches.
    write(repo, 'src/Core/AlphaHandler.cs', handler('AlphaHandler', '2'))
    const body = same(warm, repo)
    expect(body.why).toBeUndefined()
    expect(body.bound).toEqual([1, total])
    expect(body.also).toEqual([])
    expect(count(body.dump)).toBe(6)
    // FR12201 a scan's file edited in the same index: every file that scans the assembly is read again with the class.
    write(repo, 'src/Core/AlphaHandler.cs', handler('AlphaHandler', '3'))
    write(repo, 'src/Core/Registry.cs', fs.readFileSync(path.join(repo, 'src/Core/Registry.cs'), 'utf8').replace('.Count();', '.Count() + 0;'))
    const both = same(warm, repo)
    expect(both.why).toBeUndefined()
    expect(both.also).toEqual(['src/Core/Setup.cs read again through gather? scan#Acme.Core', 'src/Web/Startup.cs read again through gather? scan#Acme.Core'])
    expect(count(both.dump)).toBe(6)
    // FR12202 a scan site added in a method body ahead of a scanned class in its file: the class's place moves, so its scans' files are read again with it.
    write(repo, 'src/Core/BetaHandler.cs', handler('BetaHandler', '1', FIRST('typeof(object).Assembly.GetTypes().Length')))
    const sites = same(warm, repo)
    expect(sites.why).toBeUndefined()
    expect(sites.also).toEqual(expect.arrayContaining(['src/Core/Registry.cs read again through gather? scan#Acme.Core', 'src/Web/Startup.cs read again through gather? scan#Acme.Core']))
    expect(count(sites.dump)).toBe(6)
  }, 600_000)
})
