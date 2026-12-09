import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1292: the framework stage logged one `framework also bound … read again through <key>` line per file, thousands on a large solution
// when one widely read key brought the files in. A key that brings in more than three files is now one line with the count and the first
// three; three or fewer keep a line each. FR12320 and FR12321 are the trace; FR12322 reports the adapter version and FR12323 lists them.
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


const handler = (name: string, body = '1', before = '') => `namespace Acme;\n${before}public class ${name} : IAcmeHandler { public int Run() => ${body}; }\n`
const setup = (to: string) => `using Microsoft.Extensions.DependencyInjection;\nnamespace Acme;\npublic static class Setup\n{\n  public static void Configure(IServiceCollection services) => services.Scan(s => s.FromAssemblyOf<Marker>().AddClasses(c => c.AssignableTo<${to}>()).AsImplementedInterfaces());\n}\n`

/** Project Acme.Core scans its own assembly (Scrutor and reflection); Acme.Web references it and scans it from `n` startup files. */
const acme = (n: number) => {
  const repo = tmpDir('pm-cs-1292-repo-')
  write(repo, 'src/Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/Core/Contracts.cs', 'namespace Acme;\npublic interface IAcmeHandler { int Run(); }\npublic sealed class Marker { }\n')
  write(repo, 'src/Core/Setup.cs', setup('IAcmeHandler'))
  write(repo, 'src/Core/Registry.cs', 'using System.Linq;\nnamespace Acme;\npublic static class Registry\n{\n  public static int Count() => typeof(Marker).Assembly.GetTypes().Where(t => typeof(IAcmeHandler).IsAssignableFrom(t)).Count();\n}\n')
  write(repo, 'src/Core/AlphaHandler.cs', handler('AlphaHandler'))
  // Classes no scan or edit reaches, so the edits stay under half the files and the stage is not run whole.
  for (let i = 1; i <= 16; i++) write(repo, `src/Core/Widget${i}.cs`, `namespace Acme;\npublic class Widget${i} { public int Size() => ${i}; }\n`)
  write(repo, 'src/Web/Acme.Web.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Core/Acme.Core.csproj" /></ItemGroup></Project>\n')
  for (let i = 1; i <= n; i++) write(repo, `src/Web/Startup${i}.cs`, `using System.Linq;\nnamespace Acme.Web;\npublic static class Startup${i}\n{\n  public static int Handlers() => typeof(Acme.Marker).Assembly.GetTypes().Count(t => t.Name.EndsWith("Handler"));\n}\n`)
  return repo
}
/** Edits the scanned class and a scan's file in one index, so every other file that scans the assembly is read again through its key. */
const both = (repo: string, n: string) => {
  write(repo, 'src/Core/AlphaHandler.cs', handler('AlphaHandler', n))
  write(repo, 'src/Core/Registry.cs', fs.readFileSync(path.join(repo, 'src/Core/Registry.cs'), 'utf8').replace(/\.Count\(\)( \+ \d+)?;/, `.Count() + ${n};`))
}

describe('#1292 the framework stage logs one line for a key that brings in many files', () => {
  it('FR12320 FR12321 FR12322 FR12323 more than three files through one key log one line with the count and the first three; three or fewer log a line each', () => {
    const many = acme(4), warm = fresh(many)
    same(warm, many)
    both(many, '2')
    // FR12320 Setup.cs and four startup files come in through the scan's key: one line.
    const r = same(warm, many)
    expect(r.why).toBeUndefined()
    expect(r.also).toEqual(['5 files read again through gather? scan#Acme.Core, first src/Core/Setup.cs, src/Web/Startup1.cs, src/Web/Startup2.cs'])
    // FR12321 with one startup file, Setup.cs and it keep a line each.
    const few = acme(1), warm2 = fresh(few)
    same(warm2, few)
    both(few, '2')
    expect(same(warm2, few).also).toEqual(['src/Core/Setup.cs read again through gather? scan#Acme.Core', 'src/Web/Startup1.cs read again through gather? scan#Acme.Core'])
  }, 600_000)
})
