import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1222: a warm C# adapter read each package assembly once for every project, a cold one once per project that references it. With a
// package whose dependency is missing from the NuGet cache, a call from a test project into a referencing project that names a type of the
// missing package bound differently in each, under one snapshot id. FR11800 and FR11801 are the trace; FR11802 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const write = (dir: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) } }
const sdk = (items = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup>${items}</ItemGroup></Project>\n`

/** A NuGet cache holding Acme.Reporting, whose nuspec depends on Acme.Core, which the cache does not hold. */
function cache(): string {
  const src = tmpDir('pm-cs-1222-src-'), dir = tmpDir('pm-cs-1222-cache-')
  write(src, {
    'Acme.Core/Acme.Core.csproj': sdk(),
    'Acme.Core/Core.cs': 'namespace Acme.Core;\npublic abstract class SettingsBase { public string Name { get; set; } = ""; }\n',
    'Acme.Reporting/Acme.Reporting.csproj': sdk('<ProjectReference Include="../Acme.Core/Acme.Core.csproj" />'),
    'Acme.Reporting/Reporting.cs': 'using Acme.Core;\nnamespace Acme.Reporting;\npublic class ReporterSettings : SettingsBase { public ReporterSettings(string name) { Name = name; } }\npublic class ReportRunner { public int Run(SettingsBase settings) => 1; public int Run(int code) => 2; }\n',
  })
  execFileSync('dotnet', ['build', 'Acme.Reporting', '-c', 'Release', '-nologo', '-v:q', '-o', path.join(src, 'out')], { cwd: src, stdio: 'pipe' })
  const pkg = path.join(dir, 'acme.reporting', '1.0.0')
  fs.mkdirSync(path.join(pkg, 'lib', 'net8.0'), { recursive: true })
  fs.copyFileSync(path.join(src, 'out', 'Acme.Reporting.dll'), path.join(pkg, 'lib', 'net8.0', 'Acme.Reporting.dll'))
  fs.writeFileSync(path.join(pkg, 'acme.reporting.1.0.0.nupkg.sha512'), 'c2hhNTEy\n')
  fs.writeFileSync(path.join(pkg, 'acme.reporting.nuspec'), '<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd"><metadata><id>Acme.Reporting</id><version>1.0.0</version><authors>a</authors><description>d</description><dependencies><group targetFramework="net8.0"><dependency id="Acme.Core" version="1.0.0" /></group></dependencies></metadata></package>\n')
  return dir
}

const fresh = (repo: string, env: Record<string, string>) => {
  const d = tmpDir('pm-cs-1222-data-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args], env).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string, env: Record<string, string>) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id], env); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#1222 warm and cold C# indexes of projects whose package closure is incomplete', () => {
  it('FR11800 FR11801 a test project calling into a project with a type of a missing package seals the same rows warm and cold', () => {
    const env = { NUGET_PACKAGES: cache() }
    const repo = tmpDir('pm-cs-1222-repo-')
    write(repo, {
      'src/Acme.App/Acme.App.csproj': sdk('<PackageReference Include="Acme.Reporting" Version="1.0.0" />'),
      'src/Acme.App/Reports.cs': 'using Acme.Reporting;\nnamespace Acme.App;\npublic class Reports\n{\n    public int Make() => new ReportRunner().Run(new ReporterSettings("app"));\n    public string Use(Acme.Core.SettingsBase s) => s.Name;\n    public ReporterSettings Default() => new ReporterSettings("d");\n}\n',
      'tests/Acme.Tests/Acme.Tests.csproj': sdk('<PackageReference Include="Acme.Reporting" Version="1.0.0" /><ProjectReference Include="../../src/Acme.App/Acme.App.csproj" />'),
      'tests/Acme.Tests/ReportTests.cs': 'using Acme.Reporting;\nusing Acme.App;\nnamespace Acme.Tests;\npublic class ReportTests\n{\n    public void Runs()\n    {\n        new Reports().Use(new ReporterSettings("u"));\n        new Reports().Use(new Reports().Default());\n        new ReportRunner().Run(new Reports().Default());\n    }\n}\n',
    })
    const warm = fresh(repo, env), cold = fresh(repo, env)
    const w = cli(['--data-dir', warm, 'index', repo], { ...env, ...WARM })
    expect(w.status, w.stderr).toBe(0)
    for (const m of w.stderr.matchAll(/"msg":"warm adapter started".*?"pid":(\d+)/g)) started.add(Number(m[1]))
    expect(started.size).toBe(1)
    const c = cli(['--data-dir', cold, 'index', repo], env)
    expect(c.status, c.stderr).toBe(0)
    const ws = snapshotOf(w.stdout), cs = snapshotOf(c.stdout)
    expect(ws).toBe(cs)
    const [wd, cd] = [dump(warm, ws, env), dump(cold, cs, env)]
    // FR11801 the calls that name the missing package are unresolved for it in both, with the same compiler reason.
    expect(wd).toContain('dependency_missing')
    expect(wd).toBe(cd)
  }, 600_000)
})
