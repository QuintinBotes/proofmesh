import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1196: EF models and Refit clients relate each table mapping and client call to the file that registered it, and share keys by entity,
// context and client, so a warm C# adapter's framework stage reads again only the files an edit to an entity, a DbContext or a Refit
// interface reaches, not every file. A rule whose Finish still reads all it gathered (an EF6 table name built from every constructor call)
// runs the whole stage when a file read again shares a key with it, and says how the edit reached that key (#1244). Each index seals what a cold index seals. FR12000 to
// FR12005 are the trace; FR12006 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-fwg-')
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
const edit = (repo: string, p: string, from: string, to: string) => {
  const text = fs.readFileSync(path.join(repo, p), 'utf8')
  expect(text).toContain(from)
  fs.writeFileSync(path.join(repo, p), text.split(from).join(to))
}

const STANDINS = [
  'namespace Microsoft.EntityFrameworkCore {',
  '  public class DbContext { protected virtual void OnModelCreating(ModelBuilder modelBuilder) { } }',
  '  public class DbSet<T> where T : class { }',
  '  public class ModelBuilder { public EntityTypeBuilder<T> Entity<T>() where T : class => new EntityTypeBuilder<T>(); }',
  '  public class EntityTypeBuilder<T> where T : class { public EntityTypeBuilder<T> ToTable(string name) => this; } }',
  'namespace Refit {',
  '  [System.AttributeUsage(System.AttributeTargets.Method)] public class GetAttribute : System.Attribute { public GetAttribute(string path) { } }',
  '  public static class RefitServices { public static Microsoft.Extensions.DependencyInjection.IServiceCollection AddRefitClient<T>(this Microsoft.Extensions.DependencyInjection.IServiceCollection services, string? httpClientName = null) => services; } }',
  '',
].join('\n')
const entity = (name: string, extra = '') => `namespace Shop;\npublic class ${name} { public int Id { get; set; }${extra} }\n`
const context = (sets: string, table = 'invoices') => `using Microsoft.EntityFrameworkCore;\nnamespace Shop;\npublic class ShopDb : DbContext {\n${sets}\n  protected override void OnModelCreating(ModelBuilder modelBuilder) { modelBuilder.Entity<Invoice>().ToTable("${table}"); }\n}\n`
const SETS = '  public DbSet<Order> Orders { get; set; } = null!;\n  public DbSet<Customer> Customers { get; set; } = null!;'
const api = (route: string) => `using Refit;\nnamespace Shop;\npublic interface IOrdersApi { [Get("${route}")] System.Threading.Tasks.Task<string> GetOrder(int id); }\n`

/** One web project: EF stand-ins, four entities, a DbContext, a Refit interface, its caller and registration, and plain classes: 14 C# files. */
const shop = () => {
  const repo = tmpDir('pm-cs-fwg-repo-')
  write(repo, 'src/Shop/Shop.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n')
  write(repo, 'src/Shop/StandIns.cs', STANDINS)
  for (const name of ['Order', 'Customer', 'Invoice', 'Payment']) write(repo, `src/Shop/${name}.cs`, entity(name))
  write(repo, 'src/Shop/ShopDb.cs', context(SETS))
  write(repo, 'src/Shop/IOrdersApi.cs', api('/orders/{id}'))
  write(repo, 'src/Shop/OrdersClient.cs', 'namespace Shop;\npublic class OrdersClient { private readonly IOrdersApi api; public OrdersClient(IOrdersApi api) => this.api = api; public System.Threading.Tasks.Task<string> Load(int id) => api.GetOrder(id); }\n')
  write(repo, 'src/Shop/Startup.cs', 'using Microsoft.Extensions.DependencyInjection;\nusing Refit;\nnamespace Shop;\npublic static class Startup { public static void Configure(IServiceCollection services) { services.AddRefitClient<IOrdersApi>(httpClientName: "orders"); } }\n')
  for (const name of ['Widget', 'Gadget', 'Gizmo', 'Program']) write(repo, `src/Shop/${name}.cs`, `namespace Shop;\npublic class ${name} { public int Size() => 1; }\n`)
  return repo
}

describe('#1196 a warm C# adapter reads again only what an EF or Refit edit reaches', () => {
  it('FR12000 FR12001 FR12002 FR12003 FR12004 an entity property, a DbSet added, an entity renamed, OnModelCreating and a Refit interface', () => {
    const repo = shop()
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([13, 13])
    // FR12000 a property added to an entity: the entity and the context that maps it.
    edit(repo, 'src/Shop/Order.cs', 'public int Id', 'public int Age { get; set; } public int Id')
    expect(same(warm, repo).bound).toEqual([2, 13])
    // FR12001 a DbSet added for an entity no context mapped: the context alone.
    edit(repo, 'src/Shop/ShopDb.cs', '\n  protected', '\n  public DbSet<Payment> Payments { get; set; } = null!;\n  protected')
    expect(same(warm, repo).bound).toEqual([1, 13])
    // FR12002 an entity renamed with its DbSet: the two files.
    write(repo, 'src/Shop/Customer.cs', entity('Client'))
    edit(repo, 'src/Shop/ShopDb.cs', 'DbSet<Customer>', 'DbSet<Client>')
    expect(same(warm, repo).bound).toEqual([2, 13])
    // FR12003 the table OnModelCreating names: the context alone.
    edit(repo, 'src/Shop/ShopDb.cs', 'ToTable("invoices")', 'ToTable("billing_invoices")')
    expect(same(warm, repo).bound).toEqual([1, 13])
    // A table named in another file for an entity the context maps by DbSet: an edit to it reads that file and the context.
    write(repo, 'src/Shop/OrderMap.cs', 'using Microsoft.EntityFrameworkCore;\nnamespace Shop;\npublic static class OrderMap { public static void Apply(ModelBuilder b) => b.Entity<Order>().ToTable("orders"); }\n')
    expect(same(warm, repo).bound![1]).toBe(14)
    edit(repo, 'src/Shop/OrderMap.cs', 'ToTable("orders")', 'ToTable("sales_orders")')
    expect(same(warm, repo).bound).toEqual([2, 14])
    // FR12004 a Refit interface's route: the interface, the call through it and its registration.
    write(repo, 'src/Shop/IOrdersApi.cs', api('/v2/orders/{id}'))
    expect(same(warm, repo).bound).toEqual([3, 14])
  }, 600_000)

  it('FR12005 a file read again that builds an EF6 table name a Finish reads from every constructor call runs the whole stage and says how the edit reached it', () => {
    const repo = tmpDir('pm-cs-fwg-routes-')
    write(repo, 'src/Web/Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'src/Web/Program.cs', 'using Microsoft.AspNetCore.Builder;\nvar app = WebApplication.CreateBuilder(args).Build();\napp.MapControllerRoute("default", "{controller}/{action}");\napp.Run();\n')
    write(repo, 'src/Web/HomeController.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace Web;\npublic class HomeController : Controller { public string Index() => "home"; }\n')
    const ping = (body: string) => `using Microsoft.AspNetCore.Mvc;\nnamespace Web;\npublic class AController : Controller { [HttpGet("Other/Ping")] public string Ping() => "${body}"; }\n`
    write(repo, 'src/Web/A.cs', ping('a'))
    write(repo, 'src/Web/B.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace Web;\npublic class BController : Controller { [HttpGet("Other/Ping")] public string Ping() => "b"; [Route("Home/Index")] public string Index() => "b"; }\npublic static class BSetup { public static object Legacy() => new LegacyConfig("legacy"); }\n')
    write(repo, 'src/Web/Legacy.cs', 'namespace System.Data.Entity.ModelConfiguration { public class EntityTypeConfiguration<T> where T : class { protected void ToTable(string name) { } } }\nnamespace Web { public class Legacy { public int Id { get; set; } }\n  internal class LegacyConfig : System.Data.Entity.ModelConfiguration.EntityTypeConfiguration<Legacy> { public LegacyConfig(string name) { ToTable(name); } } }\n')
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([5, 5])
    // A.cs shares its endpoint with B.cs, which constructs the EF6 configuration whose table name a Finish reads from every constructor call.
    write(repo, 'src/Web/A.cs', ping('a2'))
    const { bound, why } = same(warm, repo)
    expect(bound).toEqual([5, 5])
    expect(why).toMatch(/^a Finish over all a rule gathered touches efnew Web\.LegacyConfig\.LegacyConfig\(string\) \(rule entity_framework\) via A\.cs → fw fw#endpoint#GET Other\/Ping → efnew Web\.LegacyConfig\.LegacyConfig\(string\)$/)
  }, 600_000)
})
