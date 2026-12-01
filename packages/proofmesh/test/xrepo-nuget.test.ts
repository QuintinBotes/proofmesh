import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, ROOT, tmpDir, tool } from './helpers.js'

// Cross-repository symbols for NuGet packages (#621): a library repository that builds Acme.Shared and an application that references it.
const FIXTURE = path.join(ROOT, 'fixtures', 'xrepo-nuget')
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()

function copy(name: 'lib' | 'app', edit?: (dir: string) => void): string {
  const dir = tmpDir(`pm-nuget-${name}-`)
  fs.cpSync(path.join(FIXTURE, name), dir, { recursive: true })
  edit?.(dir)
  git(dir, 'init', '-q')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', name)
  return dir
}

/** A NuGet global packages folder as a restore leaves it, holding Acme.Shared at each version, built from the library fixture. */
function nugetCache(id: string, ...versions: string[]): string {
  const src = tmpDir('pm-nuget-src-'), cache = tmpDir('pm-nuget-cache-')
  fs.cpSync(path.join(FIXTURE, 'lib', 'Acme.Shared'), src, { recursive: true })
  execFileSync('dotnet', ['build', '-c', 'Release', '-nologo', '-v:q', '-o', path.join(src, 'out')], { cwd: src, stdio: 'pipe' })
  for (const v of versions) {
    const dir = path.join(cache, id.toLowerCase(), v)
    fs.mkdirSync(path.join(dir, 'lib', 'net10.0'), { recursive: true })
    fs.copyFileSync(path.join(src, 'out', 'Acme.Shared.dll'), path.join(dir, 'lib', 'net10.0', 'Acme.Shared.dll'))
    fs.writeFileSync(path.join(dir, `${id.toLowerCase()}.${v}.nupkg.sha512`), 'c2hhNTEy\n')
  }
  return cache
}

/** What a case changes: files written over the library's and the application's, by path, and the package id the application references. */
type Edit = { lib?: Record<string, string>; app?: Record<string, string>; id?: string }
const write = (dir: string, files: Record<string, string> = {}) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) } }
const props = (body: string) => `<Project>\n  <PropertyGroup>\n${body}\n  </PropertyGroup>\n</Project>\n`
const lib = (version: string) => `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n${version}\n  </PropertyGroup>\n</Project>\n`
const app = (reference: string) => `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    ${reference}\n  </ItemGroup>\n</Project>\n`

/** The library and an application referencing Acme.Shared `installed`, indexed into one data directory, in a linked workspace. */
function workspace(installed = '1.2.0', edit: Edit = {}) {
  const id = edit.id ?? 'Acme.Shared'
  const d = tmpDir(), libDir = copy('lib', (dir) => write(dir, edit.lib)), appDir = copy('app', (dir) => {
    const proj = path.join(dir, 'App', 'App.csproj')
    fs.writeFileSync(proj, fs.readFileSync(proj, 'utf8').replace('Include="Acme.Shared" Version="1.2.0"', `Include="${id}" Version="${installed}"`))
    write(dir, edit.app)
  })
  const env = { NUGET_PACKAGES: nugetCache(id, installed) }
  const run = (...args: string[]) => { const r = cli(['--data-dir', d, ...args], env); expect(r.status, r.stderr).toBe(0); return r.stdout.trim() }
  run('init')
  const ids = { lib: run('repo', 'add', libDir, '--name', 'lib'), app: run('repo', 'add', appDir, '--name', 'app') }
  for (const dir of [libDir, appDir]) run('index', dir)
  run('workspace', 'add', 'shared', libDir, appDir)
  return { d, ids, linked: run('workspace', 'link', 'shared'), appCommit: git(appDir, 'rev-parse', 'HEAD') }
}

const find = (d: string, repository_id: string, qualified: string) => {
  const hit = (tool(d, 'find_symbols', { repository_id, text: qualified.split('.').pop()! }).data.symbols as Array<{ id: string; qualified_name: string }>).find((s) => s.qualified_name === qualified)
  if (!hit) throw new Error(`no ${qualified}`)
  return hit.id
}
type Rel = { type: string; resolution: string; basis?: string; other: { qualified_name?: string }; repository?: { name: string } }
const shown = (rs: Rel[]) => rs.map((r) => [r.type, r.other.qualified_name, r.resolution, r.basis, r.repository?.name])

describe('#621 FR905 FR906 C# sites into a NuGet package another workspace member builds link to its symbols', () => {
  it('FR905 the sites in app that call, inherit, implement or reference Acme.Shared are package_symbol links to the library symbols, observed at the same version', () => {
    const { d, ids, linked } = workspace()
    expect(linked).toMatch(/calls: 2 resolved[\s\S]*implements: 2 resolved[\s\S]*inherits: 1 resolved[\s\S]*references: 3 resolved/)
    const rel = (name: string, types?: string[]) => tool(d, 'get_relationships', { repository_id: ids.lib, subject_id: find(d, ids.lib, name), direction: 'in', include_workspace: true, ...(types ? { types } : {}) })
    const calls = rel('Acme.Shared.Geo.Distance')
    expect(shown(calls.data.relationships as Rel[])).toEqual([
      ['calls', 'App.Leg.Length', 'resolved', 'observed', 'app'],
      ['calls', 'App.Trip.Total', 'resolved', 'observed', 'app'],
    ])
    expect(calls.data.totals).toMatchObject({ in: 2, by_basis: { observed: 2, inferred: 0 } })
    expect(shown(rel('Acme.Shared.Shape', ['inherits']).data.relationships as Rel[])).toEqual([['inherits', 'App.Pin', 'resolved', 'observed', 'app']])
    expect(shown(rel('Acme.Shared.IMeasured', ['implements']).data.relationships as Rel[])).toEqual([['implements', 'App.Leg', 'resolved', 'observed', 'app']])
    expect(shown(rel('Acme.Shared.Shape', ['references']).data.relationships as Rel[])).toEqual([['references', 'App.Trip.outline', 'resolved', 'observed', 'app']])
    // Without include_workspace the library answers for itself alone.
    expect(tool(d, 'get_relationships', { repository_id: ids.lib, subject_id: find(d, ids.lib, 'Acme.Shared.Geo.Distance'), direction: 'in' }).data.relationships).toEqual([])
  }, 600000)

  it('FR906 analyze_impact, find_tests and trace_paths with include_workspace cross into app', () => {
    const { d, ids, appCommit } = workspace()
    const distance = find(d, ids.lib, 'Acme.Shared.Geo.Distance')
    const impact = tool(d, 'analyze_impact', { repository_id: ids.lib, subject_ids: [distance], include_workspace: true })
    expect((impact.data.dependents as Array<{ qualified_name: string; depth: number; basis: string }>).map((x) => [x.qualified_name, x.depth, x.basis])).toEqual([
      ['App.Leg.Length', 1, 'observed'], ['App.Trip.Total', 1, 'observed'], ['App.TripTests.TotalOfShortTripIsPositive', 2, 'observed'],
    ])
    const tests = tool(d, 'find_tests', { repository_id: ids.lib, subject_ids: [distance], include_workspace: true })
    expect((tests.data.tests as Array<{ qualified_name: string; depth: number; basis: string; repository?: { name: string; commit: string | null } }>).map((t) => [t.qualified_name, t.depth, t.basis, t.repository?.name, t.repository?.commit])).toEqual([
      ['App.TripTests.TotalOfShortTripIsPositive', 2, 'observed', 'app', appCommit],
    ])
    const trace = tool(d, 'trace_paths', { repository_id: ids.app, source_id: find(d, ids.app, 'App.Trip.Total'), target_id: distance, include_workspace: true }).data as unknown as { conclusion: string; relationships: Record<string, { rule: string | null }> }
    expect(trace.conclusion).toBe('path_found')
    expect(Object.values(trace.relationships).map((r) => r.rule)).toContain('package_symbol')
  }, 600000)

  it('FR905 a version mismatch is a limitation and its rows are inferred', () => {
    const { d, ids } = workspace('1.1.0')
    const env = tool(d, 'get_relationships', { repository_id: ids.lib, subject_id: find(d, ids.lib, 'Acme.Shared.Geo.Distance'), direction: 'in', include_workspace: true })
    expect(shown(env.data.relationships as Rel[]).map((r) => [r[1], r[3]])).toEqual([['App.Leg.Length', 'inferred'], ['App.Trip.Total', 'inferred']])
    expect(env.limitations).toContain('version mismatch: app uses 1.1.0, lib is 1.2.0')
  }, 600000)

  // Real monorepos set the package id and version in properties and in Directory.Build.props, and pin consumers centrally (FR907).
  const distanceRows = (installed: string, edit: Edit) => {
    const { d, ids } = workspace(installed, edit)
    return tool(d, 'get_relationships', { repository_id: ids.lib, subject_id: find(d, ids.lib, 'Acme.Shared.Geo.Distance'), direction: 'in', include_workspace: true })
  }
  const observed = (env: ReturnType<typeof distanceRows>) => {
    expect((env.data.relationships as Rel[]).map((r) => [r.other.qualified_name, r.basis])).toEqual([['App.Leg.Length', 'observed'], ['App.Trip.Total', 'observed']])
    expect(env.limitations.filter((l) => l.includes('version mismatch') || l.includes('MSBuild'))).toEqual([])
  }
  const csproj = 'Acme.Shared/Acme.Shared.csproj'

  it('FR907 a version built from $(VersionPrefix), $(VersionSuffix) and $(Version) set in Directory.Build.props is the version built', () => {
    observed(distanceRows('1.2.0-beta', {
      lib: { 'Directory.Build.props': props('    <VersionPrefix>1.2.0</VersionPrefix>\n    <VersionSuffix>beta</VersionSuffix>\n    <PackageVersion>$(Version)</PackageVersion>'), [csproj]: lib('    <Version>$(VersionPrefix)-$(VersionSuffix)</Version>') },
    }))
  }, 600000)

  it('FR907 a VersionPrefix and VersionSuffix with no Version make the version, and Directory.Build.props above the project is read', () => {
    observed(distanceRows('1.2.0-rc1', {
      lib: { 'Directory.Build.props': props('    <VersionSuffix>rc1</VersionSuffix>'), [csproj]: lib('    <VersionPrefix>1.2.0</VersionPrefix>') },
    }))
  }, 600000)

  it('FR907 a PackageId inherited from Directory.Build.props is the package id: the application installs it by that id, and the assembly name is not the id', () => {
    observed(distanceRows('1.2.0', { id: 'Acme.Shared.Pkg', lib: { 'Directory.Build.props': props('    <PackageId>Acme.Shared.Pkg</PackageId>') } }))
  }, 600000)

  it('FR907 a PackageId and Version set in the project and a version central package management pins, through a property, are read', () => {
    observed(distanceRows('1.2.0', {
      id: 'Acme.Shared.Pkg',
      lib: { [csproj]: lib('    <PackageId>Acme.Shared.Pkg</PackageId>\n    <Version>1.2.0</Version>') },
      app: {
        'App/App.csproj': app('<PackageReference Include="Acme.Shared.Pkg" />'),
        'Directory.Packages.props': '<Project>\n  <PropertyGroup>\n    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>\n    <SharedVersion>1.2.0</SharedVersion>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageVersion Include="Acme.Shared.Pkg" Version="$(SharedVersion)" />\n  </ItemGroup>\n</Project>\n',
      },
    }))
  }, 600000)

  it('FR907 a property that cannot be evaluated is a limitation naming it, and the rows are still there, inferred', () => {
    const env = distanceRows('1.2.0', { lib: { [csproj]: lib('    <Version>$(BuildNumber)</Version>') } })
    expect((env.data.relationships as Rel[]).map((r) => [r.other.qualified_name, r.basis])).toEqual([['App.Leg.Length', 'inferred'], ['App.Trip.Total', 'inferred']])
    expect(env.limitations).toContain('lib sets the package id or version with MSBuild properties that could not be evaluated (BuildNumber); links into it from app are inferred')
  }, 600000)

  it('FR3240 a consumer version written with a property that cannot be evaluated is a limitation naming it, and the rows are still there, inferred', () => {
    const env = distanceRows('1.2.0', { app: { 'App/App.csproj': app('<PackageReference Include="Acme.Shared" Version="$(SharedVersion)" />') } })
    expect((env.data.relationships as Rel[]).map((r) => [r.other.qualified_name, r.basis])).toEqual([['App.Leg.Length', 'inferred'], ['App.Trip.Total', 'inferred']])
    expect(env.limitations).toContain('app sets its version of the package lib builds with MSBuild properties that could not be evaluated (SharedVersion); its links into lib are inferred')
  }, 600000)
})
