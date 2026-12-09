import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir, tool } from './helpers.js'

// #1262 and #1263: a ServiceDescriptor passed to Add, TryAddEnumerable or Replace registers like the Add* call it stands for (FR12140, FR12141),
// the accessor note covers instance and static accessors (FR12142), a warm C# adapter logs each extra file its framework stage read and the real
// reason a Razor file stays in its project's unit (FR12143, FR12144), and a file the size cap excluded is named so (FR12145).
// The expected answers are written by hand from the repro in #1262. FR12146 is the traceability entry and changelog line.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-descriptors-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns the warm run's log. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return r.stderr
}
const rows = (d: string, name: string, path: string, types: string[]) =>
  ((tool(d, 'get_relationships', { subject_id: { name, path }, types, direction: 'in' }).data as unknown as { relationships: Array<{ other: { name: string } }> }).relationships).map((r) => r.other.name).sort()

const PROJECT = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n'
const MODEL = `namespace App;
public interface IAcmeStep { int Run(); }
public interface IAcmeLedger { int Count(); }
public sealed class AcmeLedger : IAcmeLedger { public int Count() => 1; }
public sealed class AcmeFirstStep(IAcmeLedger ledger) : IAcmeStep { public int Run() => ledger.Count(); }
public sealed class AcmeSecondStep(IAcmeLedger ledger) : IAcmeStep { public int Run() => ledger.Count() + 1; }
public sealed class AcmeThirdStep(IAcmeLedger ledger) : IAcmeStep { public int Run() => ledger.Count() + 2; }
public sealed class AcmeFourthStep(IAcmeLedger ledger) : IAcmeStep { public int Run() => ledger.Count() + 3; }
public sealed class AcmeFifthStep(IAcmeLedger ledger) : IAcmeStep { public int Run() => ledger.Count() + 4; }
`
const SETUP = `using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
namespace App;
public static class AcmeSetup
{
    public static void AddAcme(this IServiceCollection services)
    {
        services.AddScoped<IAcmeLedger, AcmeLedger>();
        services.TryAddEnumerable(ServiceDescriptor.Scoped<IAcmeStep, AcmeFirstStep>());
        AddStep<AcmeSecondStep>(services);
        services.AddScoped<IAcmeStep, AcmeThirdStep>();
        services.TryAddEnumerable(ServiceDescriptor.Describe(typeof(IAcmeStep), typeof(AcmeFourthStep), ServiceLifetime.Scoped));
        services.Add(new ServiceDescriptor(typeof(IAcmeStep), typeof(AcmeFifthStep), ServiceLifetime.Singleton));
    }
    private static void AddStep<TStep>(IServiceCollection services) where TStep : class, IAcmeStep
        => services.TryAddEnumerable(ServiceDescriptor.Scoped<IAcmeStep, TStep>());
}
`
const MODEL_FILE = 'src/App/Model.cs'
const STEPS = ['AcmeFifthStep', 'AcmeFirstStep', 'AcmeFourthStep', 'AcmeSecondStep', 'AcmeThirdStep']
const web = () => {
  const repo = tmpDir('pm-cs-descriptors-repo-')
  write(repo, 'src/App/App.csproj', PROJECT)
  write(repo, MODEL_FILE, MODEL)
  write(repo, 'src/App/AcmeSetup.cs', SETUP)
  return repo
}

describe('FR12140 FR12141 a ServiceDescriptor passed to Add, TryAdd, TryAddEnumerable or Replace registers, directly and through a generic helper', () => {
  it('the #1262 repro gives every step under registered_as and under injects, and warm equals cold', () => {
    const repo = web()
    const warm = fresh(repo)
    same(warm, repo)
    expect(rows(warm, 'IAcmeStep', MODEL_FILE, ['registered_as'])).toEqual(STEPS)
    expect(rows(warm, 'IAcmeLedger', MODEL_FILE, ['injects'])).toEqual(STEPS)
    // A body edit of the helper's registration is followed warm too: the second step goes when the helper stops registering it.
    write(repo, 'src/App/AcmeSetup.cs', SETUP.replace('AddStep<AcmeSecondStep>(services);', ''))
    same(warm, repo)
    expect(rows(warm, 'IAcmeStep', MODEL_FILE, ['registered_as'])).toEqual(STEPS.filter((s) => s !== 'AcmeSecondStep'))
  }, 300000)
})

describe('FR12142 an injects answer with no rows names a class fetched through an instance or a static accessor', () => {
  it('covers this.components.Get<T>() and Acme.Components.Get<T>()', () => {
    const repo = tmpDir('pm-cs-accessor-repo-')
    write(repo, 'src/App/App.csproj', PROJECT)
    write(repo, 'src/App/Model.cs', `namespace App;
public sealed class Components { public T Get<T>() where T : new() => new T(); public static T Of<T>() where T : new() => new T(); }
public static class Acme { public static Components Components { get; } = new(); }
public sealed class Labeler { public int Size() => 1; }
public sealed class Stamper { public int Size() => 2; }
public sealed class InstanceUser { private readonly Components components = new(); public int Run() => this.components.Get<Labeler>().Size(); }
public sealed class StaticUser { public int Run() => Acme.Components.Get<Stamper>().Size(); }
`)
    const d = fresh(repo)
    same(d, repo)
    for (const name of ['Labeler', 'Stamper']) {
      const limits = tool(d, 'get_relationships', { subject_id: { name, path: 'src/App/Model.cs' }, types: ['injects'], direction: 'in' }).limitations as string[]
      expect(limits.some((l) => /calls? a generic accessor \(Get<T>\(\), Resolve<T>\(\)\) with it as the type argument/.test(l)), name).toBe(true)
    }
  }, 300000)
})

const forwarder = (inner: string) => `using Microsoft.AspNetCore.Mvc;\nnamespace App;\npublic abstract class BaseController : Controller\n{\n  protected ActionResult Show(string name) => ${inner};\n}\n`

describe('FR12143 FR12144 a warm C# adapter logs each extra file its framework stage read, and the real reason a view stays in its unit', () => {
  it('names the file and the key that brought it in, and what keeps a view in its unit', () => {
    const repo = tmpDir('pm-cs-logs-repo-')
    write(repo, 'src/App/App.csproj', PROJECT)
    write(repo, 'src/App/BaseController.cs', forwarder('View(name)'))
    write(repo, 'src/App/PagesController.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace App;\npublic sealed class PagesController : BaseController\n{\n  public ActionResult Home() => Show("Home");\n}\n')
    write(repo, 'src/App/Views/Pages/Home.cshtml', '<p>home</p>\n')
    write(repo, 'src/App/Views/_ViewImports.cshtml', '@using System\n')
    for (const name of ['Widget', 'Gadget', 'Gizmo', 'Sprocket', 'Lever']) write(repo, `src/App/${name}.cs`, `namespace App;\npublic class ${name} { public int Size() => 1; }\n`)
    const warm = fresh(repo)
    same(warm, repo)
    write(repo, 'src/App/BaseController.cs', forwarder('View("Gone")'))
    const log = same(warm, repo)
    expect(log).toMatch(/"message":"framework also bound src\/App\/PagesController\.cs read again through fw\? fw#mvc_forwarder#App\.BaseController\.Show\(string\)"/)
    write(repo, 'src/App/Views/Pages/Home.cshtml', '@{ int x = ; }\n<p>home again</p>\n')
    const view = same(warm, repo)
    expect(view).toMatch(/"message":"src\/App\/Views\/Pages\/Home\.cshtml stays in its project's unit: its generated C# has errors without build evaluation, so other files may read it without writing a name"/)
    expect(view).not.toContain('a global using, an assembly attribute, a top-level statement or a syntax error')
  }, 300000)
})

describe('FR12145 a file the size cap excluded is named as excluded, not as holding no symbols', () => {
  it('answers with the cap, and a file with no symbols that was read keeps the old words', () => {
    const repo = tmpDir('pm-ts-cap-repo-')
    write(repo, 'src/small.ts', 'export const small = 1\n')
    write(repo, 'src/big.ts', `export const big = 1\n// ${'x'.repeat(1048576)}\n`)
    const d = fresh(repo)
    expect(cli(['--data-dir', d, 'index', repo]).status).toBe(0)
    const ask = (p: string) => { try { tool(d, 'get_relationships', { subject_id: { name: 'big', path: p }, types: ['calls'] }); return '' } catch (e) { return String((e as Error).message) } }
    expect(ask('src/big.ts')).toContain('no symbol named big in src/big.ts (that file is over the size cap of 1048576 bytes and was excluded from the index, not read)')
    expect(ask('src/missing.ts')).toContain('no symbol named big in src/missing.ts (no symbols in that file)')
  }, 300000)
})
