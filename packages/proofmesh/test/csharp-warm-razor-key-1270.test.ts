import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1270 part 2: a Razor view the edit did not touch, brought in through a req key or because it writes a name the edit changed, ran a warm
// C# adapter's whole framework stage. Its text, and so its generated C#, is unchanged (#1198), so it is now read again like any other file;
// an edited view still runs the whole stage as #1240 says. Each index seals what a cold index seals. FR12240 to FR12243 are the trace;
// FR12244 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1270k-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns the framework stage's bound files, its fallback reason and the files it also bound. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const why = /"message":"framework bound in all files: ([^"]+)"/.exec(r.stderr)?.[1]
  const also = [...r.stderr.matchAll(/"message":"framework also bound ([^"]+)"/g)].map((m) => m[1]!)
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { bound: bound[0], why, also }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const AUDIT = 'src/Acme.Core/Audit.cs'
const SERVICE = 'src/Acme.Core/WidgetService.cs'
const VIEW = 'src/Acme.Web/Views/Home/Index.cshtml'

/** The comment's 25-file repro: Acme.Core (Widget, Audit, WidgetService, 20 fillers) and Acme.Web (a controller and a view that logs its Widget model). */
const repoWith = () => {
  const repo = tmpDir('pm-cs-1270k-repo-')
  write(repo, 'src/Acme.Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/Acme.Core/Widget.cs', 'namespace Acme.Core;\npublic interface IEntity { }\npublic sealed class Widget : IEntity { }\n')
  write(repo, AUDIT, 'namespace Acme.Core;\npublic static class Audit { public static void Log(IEntity e) { } }\n')
  write(repo, SERVICE, 'namespace Acme.Core;\npublic class WidgetService { public int Count(Widget w) { Audit.Log(w); return 1; } }\n')
  for (let i = 1; i <= 20; i++) write(repo, `src/Acme.Core/Filler${i}.cs`, `namespace Acme.Core;\npublic sealed class Filler${i} { public int Value() => ${i}; }\n`)
  write(repo, 'src/Acme.Web/Acme.Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Acme.Core/Acme.Core.csproj" /></ItemGroup></Project>\n')
  write(repo, 'src/Acme.Web/Controllers/HomeController.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace Acme.Web.Controllers;\npublic class HomeController : Controller { public IActionResult Index() => View(new Acme.Core.Widget()); }\n')
  write(repo, VIEW, '@model Acme.Core.Widget\n@{ Acme.Core.Audit.Log(Model); }\n<div>widget</div>\n')
  return repo
}

describe('#1270 an unchanged Razor view a key or a changed name brings in is read again, not the whole warm C# framework stage', () => {
  it('FR12240 FR12241 FR12242 adding Gadget.cs called from WidgetService binds a few files, the view through its req key', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    same(warm, repo)
    write(repo, 'src/Acme.Core/Gadget.cs', 'namespace Acme.Core;\npublic sealed class Gadget { public int Size() => 1; }\n')
    write(repo, SERVICE, 'namespace Acme.Core;\npublic class WidgetService { public int Count(Widget w) { Audit.Log(w); _ = new Gadget().Size(); return 1; } }\n')
    const r = same(warm, repo)
    expect(r.why).toBeUndefined()
    expect(r.bound![0]).toBeLessThanOrEqual(5)
    expect(r.bound![0]).toBeLessThan(r.bound![1]!)
    expect(r.also).toContainEqual(expect.stringMatching(/^src\/Acme\.Web\/Views\/Home\/Index\.cshtml read again through req \S*Widget/))
  }, 600_000)

  it('FR12240 FR12243 a public member added to Audit, which the view names, binds a few files', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    same(warm, repo)
    write(repo, AUDIT, 'namespace Acme.Core;\npublic static class Audit { public static void Log(IEntity e) { } public static void Note(IEntity e) { } }\n')
    const r = same(warm, repo)
    expect(r.why).toBeUndefined()
    expect(r.bound![0]).toBeLessThanOrEqual(5)
    expect(r.bound![0]).toBeLessThan(r.bound![1]!)
  }, 600_000)
})
