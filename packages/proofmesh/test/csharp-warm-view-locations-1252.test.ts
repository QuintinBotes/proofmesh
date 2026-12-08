import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1252: a View call reads the project's view location formats, a forwarder's callers read its body, and a DI wrapper's callers read its body.
// Each is a reader and writer key, not one shared key: an edit to a writer reads its readers again, an edit to a reader reaches nothing through
// the key. So a body edit in a file that calls View binds that file alone, while a location format edit still reads every View call again.
// Each index seals what a cold index seals. FR12020 to FR12022 are the trace; FR12023 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-vloc-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns how many files the warm framework stage bound, of how many, and the dump. */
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
const RENDERS = /"type":"renders","origin":"framework_adapter","resolution":"resolved"/g
const renders = (d: string) => d.match(RENDERS)?.length ?? 0

const EF = [
  'namespace Microsoft.EntityFrameworkCore {',
  '  public class DbContext { protected virtual void OnModelCreating(ModelBuilder modelBuilder) { } }',
  '  public class DbSet<T> where T : class { }',
  '  public class ModelBuilder { public EntityTypeBuilder<T> Entity<T>() where T : class => new EntityTypeBuilder<T>(); }',
  '  public class EntityTypeBuilder<T> where T : class { public EntityTypeBuilder<T> ToTable(string name) => this; } }',
  '',
].join('\n')
const HELPERS = 'using Microsoft.AspNetCore.Mvc;\nnamespace Acme;\npublic static class AcmeViewHelpers\n{\n  public static ViewResult WithLayout(this Controller c, string view, string layout, object model)\n  {\n    c.ViewData["Layout"] = layout;\n    return c.View(view, model);\n  }\n}\n'
const controller = (name: string) => `using Microsoft.AspNetCore.Mvc;\nnamespace Acme;\npublic class ${name}Controller : Controller\n{\n  public IActionResult Index() => View();\n  public IActionResult Wrapped() => this.WithLayout("Index", "_Wide", 1);\n}\n`
const REPO = 'using Microsoft.Extensions.DependencyInjection;\nnamespace Acme;\npublic interface IRepo<T> where T : class { }\npublic class Repo<T> : IRepo<T> where T : class { public Repo(AcmeDb db) { } }\npublic interface IAudit { }\npublic class Audit : IAudit { }\npublic class LoudAudit : IAudit { }\npublic static class RepoServices\n{\n  public static IServiceCollection AddRepo<T>(this IServiceCollection s) where T : class { s.AddScoped<IAudit, Audit>(); return s.AddScoped<IRepo<T>, Repo<T>>(); }\n}\n'
const startup = (formats: string) => `using Microsoft.AspNetCore.Mvc.Razor;\nusing Microsoft.Extensions.DependencyInjection;\nnamespace Acme;\npublic static class Startup\n{\n  public static void Configure(IServiceCollection s)\n  {\n    s.Configure<RazorViewEngineOptions>(o => { ${formats} });\n    s.AddRepo<AcmeInvoice>();\n  }\n}\n`

/** One web project: an extension class calling c.View, three controllers calling View, a generic DI helper, an EF DbContext and plain classes. */
const acme = () => {
  const repo = tmpDir('pm-cs-vloc-repo-')
  write(repo, 'src/Acme/Acme.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n')
  write(repo, 'src/Acme/EfStandIns.cs', EF)
  write(repo, 'src/Acme/AcmeViewHelpers.cs', HELPERS)
  for (const name of ['Home', 'Orders', 'Invoices']) {
    write(repo, `src/Acme/${name}Controller.cs`, controller(name))
    write(repo, `src/Acme/Views/${name}/Index.cshtml`, `<p>${name}</p>\n`)
    write(repo, `src/Acme/Other/${name}/Index.cshtml`, `<p>other ${name}</p>\n`)
  }
  write(repo, 'src/Acme/AcmeInvoice.cs', 'namespace Acme;\npublic class AcmeInvoice { public int Id { get; set; } }\n')
  write(repo, 'src/Acme/AcmeDb.cs', 'using Microsoft.EntityFrameworkCore;\nnamespace Acme;\npublic class AcmeDb : DbContext\n{\n  public DbSet<AcmeInvoice> Invoices { get; set; } = null!;\n  protected override void OnModelCreating(ModelBuilder modelBuilder) { modelBuilder.Entity<AcmeInvoice>().ToTable("acme_invoices"); }\n}\n')
  write(repo, 'src/Acme/Repo.cs', REPO)
  write(repo, 'src/Acme/Startup.cs', startup(''))
  for (const name of ['Widget', 'Gadget', 'Gizmo', 'Sprocket', 'Lever', 'Crank']) write(repo, `src/Acme/${name}.cs`, `namespace Acme;\npublic class ${name} { public int Size() => 1; }\n`)
  return repo
}

describe('#1252 a warm C# adapter follows view locations, forwarders and DI wrappers from writer to reader only', () => {
  it('FR12020 FR12021 FR12022 a View caller body edit, a location format edit and a DI wrapper body edit', () => {
    const repo = acme()
    const warm = fresh(repo)
    const first = same(warm, repo)
    const total = first.bound![1]!
    expect(first.bound).toEqual([total, total])
    const resolved = renders(first.dump)
    expect(resolved).toBeGreaterThan(0)
    // FR12020 a body edit in the extension class that calls c.View: that file alone.
    edit(repo, 'src/Acme/AcmeViewHelpers.cs', 'c.ViewData["Layout"] = layout;', 'var wide = layout; c.ViewData["Layout"] = wide;')
    const body = same(warm, repo)
    expect(body.why).toBeUndefined()
    expect(body.bound).toEqual([1, total])
    // FR12021 a ViewLocationFormats edit: the options file, every file that calls View, whose renders rows change, and the DI helper, which
    // registers Audit as the options file's call to it does (a shared constructed-implementation key).
    write(repo, 'src/Acme/Startup.cs', startup('o.ViewLocationFormats.Clear();'))
    const cleared = same(warm, repo)
    expect(cleared.bound).toEqual([6, total])
    expect(renders(cleared.dump)).toBeLessThan(resolved)
    write(repo, 'src/Acme/Startup.cs', startup('o.ViewLocationFormats.Clear(); o.ViewLocationFormats.Add("/Other/{1}/{0}.cshtml");'))
    const other = same(warm, repo)
    expect(other.bound).toEqual([6, total])
    expect(other.dump).toContain('Other/Home/Index.cshtml')
    expect(renders(other.dump)).toBe(resolved)
    // FR12022 a DI wrapper's body: the wrapper's file and its call site, whether it registers its type parameters or a concrete type.
    edit(repo, 'src/Acme/Repo.cs', 'AddScoped<IRepo<T>, Repo<T>>', 'AddTransient<IRepo<T>, Repo<T>>')
    expect(same(warm, repo).bound).toEqual([2, total])
    edit(repo, 'src/Acme/Repo.cs', 'AddScoped<IAudit, Audit>', 'AddScoped<IAudit, LoudAudit>')
    expect(same(warm, repo).bound).toEqual([2, total])
  }, 600_000)
})
