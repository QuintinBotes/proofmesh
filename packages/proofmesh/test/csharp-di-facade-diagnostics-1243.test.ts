import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir, tool } from './helpers.js'

// #1243 and #1244: a generic DI facade that yields no registration says why (a debug line and a limitation line), a facade reached through
// other project references is followed, `index --timings` shows the compaction wait, and a new warm process gives its real reason.
// FR11980 and FR11981 are the diagnostics, FR11982 the facade's own project references, FR11983 and FR11984 the timings and the warm reason, FR11985 lists them.
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const csproj = (sdk: string, refs: string[] = [], packages: string[] = []) => `<Project Sdk="${sdk}"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup>${refs.map((r) => `<ProjectReference Include="${r}" />`).join('')}${packages.map((r) => `<PackageReference Include="${r}" Version="8.0.0" />`).join('')}</ItemGroup></Project>\n`
const FACADE = 'using Microsoft.Extensions.DependencyInjection;\nnamespace Acme;\npublic sealed class AcmeServiceRegistry(IServiceCollection inner)\n{\n  public void Add<TService, TImplementation>(bool keyed = false) where TService : class where TImplementation : class, TService\n  {\n    if (keyed) inner.AddKeyedScoped<TService, TImplementation>(typeof(TImplementation).Name);\n    else inner.AddScoped<TService, TImplementation>();\n  }\n}\n'
const STARTUP = 'using Acme; using Core;\nnamespace App;\npublic static class Startup { public static void Configure(AcmeServiceRegistry r) { r.Add<IPrice, Price>(); } }\n'
const CORE = 'namespace Core;\npublic interface IPrice { int Of(); }\npublic sealed class Price : IPrice { public int Of() => 1; }\n'

/** Core, a facade project and a web project; `dependency` is what the facade's project references. Central package management, as in the issue. */
const solution = (dependency: 'none' | 'core') => {
  const repo = tmpDir('pm-cs-facade-diag-')
  write(repo, 'Directory.Packages.props', '<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageVersion Include="Microsoft.Extensions.DependencyInjection.Abstractions" Version="8.0.0" /></ItemGroup></Project>\n')
  write(repo, 'Core/Core.csproj', dependency === 'core' ? csproj('Microsoft.NET.Sdk', [], ['Microsoft.Extensions.DependencyInjection.Abstractions']).replace(' Version="8.0.0"', '') : csproj('Microsoft.NET.Sdk'))
  write(repo, 'Core/Core.cs', CORE)
  write(repo, 'Facade/Facade.csproj', csproj('Microsoft.NET.Sdk', ['../Core/Core.csproj']))
  write(repo, 'Facade/Facade.cs', FACADE)
  write(repo, 'App/App.csproj', csproj('Microsoft.NET.Sdk.Web', ['../Facade/Facade.csproj']))
  write(repo, 'App/Startup.cs', STARTUP)
  return repo
}
const indexed = (repo: string, args: string[] = [], env: Record<string, string> = {}) => {
  const d = tmpDir('pm-cs-facade-diag-data-')
  for (const a of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...a]).status).toBe(0)
  const r = cli(['--data-dir', d, 'index', repo, ...args], { PROOFMESH_LOG_LEVEL: 'debug', ...env })
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  return { d, r }
}
const classId = (d: string, name: string) => ((tool(d, 'find_symbols', { text: name }).data as { symbols: Array<{ id: string; name: string; kind: string }> }).symbols.find((s) => s.name === name && s.kind === 'class')!).id
const registrations = (d: string) => (tool(d, 'get_relationships', { subject_id: classId(d, 'Price'), types: ['registered_as'], direction: 'both' }))

describe('#1243 a generic facade that yields no registration says why', () => {
  it('FR11980 FR11981 a facade whose inner call does not resolve logs the failed step, and registered_as and injects answers count it', () => {
    // No project references the DI package, so the facade body's AddScoped call has no symbol.
    const { d, r } = indexed(solution('none'))
    expect(r.stderr).toMatch(/"message":"DI facade call not followed: Acme\.AcmeServiceRegistry\.Add<TService, TImplementation>\(bool\) at App\/Startup\.cs: inner symbol of AddScoped unresolved"/)
    for (const types of [['registered_as'], ['injects']]) {
      const limits = tool(d, 'get_relationships', { subject_id: classId(d, 'Price'), types, direction: 'both' }).limitations as string[]
      expect(limits.filter((l) => /^1 call to a generic registration facade could not be followed/.test(l))).toHaveLength(1)
    }
    // Other answers do not carry it.
    expect((tool(d, 'get_relationships', { subject_id: classId(d, 'Price'), types: ['calls'], direction: 'both' }).limitations as string[]).some((l) => /registration facade/.test(l))).toBe(false)
  }, 300000)

  it('FR11982 a facade whose project reaches the DI package through another project (central package management) registers the call\'s types, with no debug line or limitation', () => {
    const { d, r } = indexed(solution('core'))
    expect(r.stderr).not.toContain('DI facade call not followed')
    const rel = registrations(d)
    expect((rel.data as { relationships: unknown[] }).relationships).toHaveLength(1)
    expect((rel.limitations as string[]).some((l) => /registration facade/.test(l))).toBe(false)
  }, 300000)
})

describe('#1244 timings and warm reasons', () => {
  it('FR11983 --timings shows the compaction wait after publish, and only when asked', () => {
    const repo = solution('core')
    expect(indexed(repo).r.stdout).not.toContain('compaction (after publish)')
    expect(indexed(repo, ['--timings']).r.stdout).toMatch(/\n {2}seal: compaction \(after publish\) \d+\n/)
  }, 300000)

  it('FR11984 a new warm process says it reads every file, not a split type in a file that is not the cause', () => {
    const repo = solution('core')
    write(repo, 'Core/Parts.cs', 'namespace Core;\npublic partial class Split { public int A() => 1; }\n')
    write(repo, 'Core/PartsTests.cs', 'namespace Core;\npublic partial class Split { public int B() => 2; }\n')
    const { r } = indexed(repo, [], { PROOFMESH_WARM: '1', PROOFMESH_WARM_IDLE_MS: '120000' })
    expect([...r.stderr.matchAll(/"message":"declarations read in all files: ([^"]+)"/g)].map((m) => m[1])).toEqual(['a new warm process reads every file'])
  }, 300000)
})
