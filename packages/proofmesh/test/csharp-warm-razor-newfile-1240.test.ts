import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1240: a markup-only Razor edit ran a warm C# adapter's whole framework stage; it now reads only the view, as a method-body edit reads
// its file. An edit to a view's `@model` or `@inject` still runs the whole stage. #1241: a .cs file added whose types other files name
// only inside method bodies (or as a member's own name) joined its project's unit, which re-keyed every file of the project and of the
// projects that reference it; it is now left out, and each file that writes its type's name is keyed by it. Each index seals what a cold
// index seals. FR11960 to FR11965 are the trace; FR11967 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1240-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns the framework stage's bound files and fallback reason, and how many files' facts were analysed again (0 when an earlier snapshot of the tree is current again). */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const why = /"message":"framework bound in all files: ([^"]+)"/.exec(r.stderr)?.[1]
  const reuse = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  const text = dump(cold, c)
  expect(dump(warm, w)).toBe(text)
  expect(w).toBe(c)
  return { bound: bound[0], why, analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : / unchanged$/m.test(r.stdout) ? 0 : 'all', whole: /snapshot built whole: (.*)/.exec(r.stdout)?.[1], dump: text }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

/** Acme.Web references Acme.Billing: a controller, its view, a registered clock, and a file that imports Acme.Billing. 10 C# and Razor files. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-1240-repo-')
  write(repo, 'src/Acme.Billing/Acme.Billing.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/Acme.Billing/Invoice.cs', 'namespace Acme.Billing;\npublic class Invoice { public int Total() => 1; }\n')
  write(repo, 'src/Acme.Billing/Ledger.cs', 'namespace Acme.Billing;\npublic class Ledger { public int Sum() => 2; }\n')
  write(repo, 'src/Acme.Web/Acme.Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Acme.Billing/Acme.Billing.csproj" /></ItemGroup></Project>\n')
  write(repo, 'src/Acme.Web/HomeModel.cs', 'namespace Acme.Web;\npublic class HomeModel { public bool Show { get; set; } }\npublic class OtherModel { public bool Show { get; set; } }\n')
  write(repo, 'src/Acme.Web/Clock.cs', 'namespace Acme.Web;\npublic interface IClock { int Now(); }\npublic class Clock : IClock { public int Now() => 0; }\n')
  write(repo, 'src/Acme.Web/Startup.cs', 'using Microsoft.Extensions.DependencyInjection;\nnamespace Acme.Web;\npublic static class Startup { public static void Configure(IServiceCollection services) { services.AddSingleton<IClock, Clock>(); } }\n')
  write(repo, 'src/Acme.Web/Pay.cs', 'using Acme.Billing;\nnamespace Acme.Web;\npublic class Pay { public int Go() => new Invoice().Total(); }\n')
  write(repo, 'src/Acme.Web/Settings.cs', 'namespace Acme.Web;\npublic class Settings { public int AcmeProbe { get; set; } }\n')
  write(repo, 'src/Acme.Web/Controllers/HomeController.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace Acme.Web.Controllers;\npublic class HomeController : Controller { public IActionResult Index() => View(new Acme.Web.HomeModel()); }\n')
  write(repo, 'src/Acme.Web/Views/Home/Index.cshtml', view('Acme.Web.HomeModel', 'row'))
  return repo
}
const view = (model: string, css: string, inject = '') => `@model ${model}\n${inject}@if (Model.Show) { <div class="${css}">Invoices</div> }\n`

describe('#1240 a markup-only Razor edit reads only the view in a warm C# framework stage', () => {
  it('FR11960 FR11961 markup binds one file and patches; a changed @model or @inject runs the whole stage', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([9, 9])
    // FR11960 the issue's edit: only the view is bound, and only its facts are analysed again.
    write(repo, 'src/Acme.Web/Views/Home/Index.cshtml', view('Acme.Web.HomeModel', 'row note'))
    const markup = same(warm, repo)
    expect(markup).toMatchObject({ bound: [1, 9], why: undefined, analysed: 1, whole: undefined })
    // FR11961 the view's model type changes its class's base: the whole stage runs.
    write(repo, 'src/Acme.Web/Views/Home/Index.cshtml', view('Acme.Web.OtherModel', 'row note'))
    expect(same(warm, repo).why).toBe('an edit reaches a Razor file, first src/Acme.Web/Views/Home/Index.cshtml')
    // FR11961 an `@inject` declares a property the view's class did not have: the whole stage runs.
    write(repo, 'src/Acme.Web/Views/Home/Index.cshtml', view('Acme.Web.OtherModel', 'row note', '@inject Acme.Web.IClock Clock\n'))
    expect(same(warm, repo).why).toBe('an edit reaches a Razor file, first src/Acme.Web/Views/Home/Index.cshtml')
    // And markup again after them: one file.
    write(repo, 'src/Acme.Web/Views/Home/Index.cshtml', view('Acme.Web.OtherModel', 'row', '@inject Acme.Web.IClock Clock\n'))
    expect(same(warm, repo).bound).toEqual([1, 9])
  }, 600_000)
})

describe('#1241 a .cs file added re-analyses only the files that write the names it declares', () => {
  it('FR11962 FR11963 a file nothing references, and one only a member of another type is named like, re-analyse only themselves and their readers', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    same(warm, repo)
    // FR11962 the issue's file: itself and Pay.cs, whose `using Acme.Billing` imports it.
    write(repo, 'src/Acme.Billing/AcmeLog.cs', 'namespace Acme.Billing;\ninternal static class AcmeLog { public static int Value => 1; }\n')
    expect(same(warm, repo)).toMatchObject({ bound: [1, 10], analysed: 2 })
    // FR11963 a type named like Settings' property: itself, Settings.cs, which writes the name, and Pay.cs; no other file of either project.
    // The framework stage reads Settings.cs too, as it reads every file that writes a name an edit declares.
    write(repo, 'src/Acme.Billing/AcmeProbe.cs', 'namespace Acme.Billing;\ninternal static class AcmeProbe { public static int Value => 1; }\n')
    expect(same(warm, repo)).toMatchObject({ bound: [2, 11], analysed: 3 })
    // Removed: the tree is the one before it was added, whose snapshot is current again.
    fs.rmSync(path.join(repo, 'src/Acme.Billing/AcmeProbe.cs'))
    expect(same(warm, repo).analysed).toBe(0)
  }, 600_000)

  it('FR11964 FR12121 a type a method body names unresolved reaches that file; one a declaration names reaches the files that can bind it', () => {
    const repo = repoWith()
    write(repo, 'src/Acme.Web/Tax.cs', 'namespace Acme.Web;\npublic class Tax { public int Vat() => Acme.Billing.Rates.Vat(); }\n')
    write(repo, 'src/Acme.Web/Shop.cs', 'namespace Acme.Web;\npublic class Shop { public Acme.Billing.Coupon? Best() => null; }\n')
    const warm = fresh(repo)
    same(warm, repo)
    // FR11964 Tax.cs's call resolves to the new method: the new file, Tax.cs and Pay.cs are analysed again.
    write(repo, 'src/Acme.Billing/Rates.cs', 'namespace Acme.Billing;\npublic static class Rates { public static int Vat() => 21; }\n')
    const added = same(warm, repo)
    expect(added.analysed).toBe(3)
    expect(added.dump).toMatch(/Acme\.Billing\.Rates\.Vat/)
    // FR12121 Shop.cs's return type names the new type, so a file that names Shop or Best can reach it: the new file, Shop.cs and Pay.cs,
    // whose `using Acme.Billing` imports it, are analysed again, not both projects (FR11965 re-analysed them).
    write(repo, 'src/Acme.Billing/Coupon.cs', 'namespace Acme.Billing;\npublic class Coupon { public int Off() => 5; }\n')
    expect(same(warm, repo).analysed).toBe(3)
  }, 600_000)
})
