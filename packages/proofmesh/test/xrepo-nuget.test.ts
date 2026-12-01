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
function nugetCache(...versions: string[]): string {
  const src = tmpDir('pm-nuget-src-'), cache = tmpDir('pm-nuget-cache-')
  fs.cpSync(path.join(FIXTURE, 'lib', 'Acme.Shared'), src, { recursive: true })
  execFileSync('dotnet', ['build', '-c', 'Release', '-nologo', '-v:q', '-o', path.join(src, 'out')], { cwd: src, stdio: 'pipe' })
  for (const v of versions) {
    const dir = path.join(cache, 'acme.shared', v)
    fs.mkdirSync(path.join(dir, 'lib', 'net10.0'), { recursive: true })
    fs.copyFileSync(path.join(src, 'out', 'Acme.Shared.dll'), path.join(dir, 'lib', 'net10.0', 'Acme.Shared.dll'))
    fs.writeFileSync(path.join(dir, `acme.shared.${v}.nupkg.sha512`), 'c2hhNTEy\n')
  }
  return cache
}

/** The library and an application referencing Acme.Shared `installed`, indexed into one data directory, in a linked workspace. */
function workspace(installed = '1.2.0') {
  const d = tmpDir(), lib = copy('lib'), app = copy('app', (dir) => {
    const proj = path.join(dir, 'App', 'App.csproj')
    fs.writeFileSync(proj, fs.readFileSync(proj, 'utf8').replace('Version="1.2.0"', `Version="${installed}"`))
  })
  const env = { NUGET_PACKAGES: nugetCache(installed) }
  const run = (...args: string[]) => { const r = cli(['--data-dir', d, ...args], env); expect(r.status, r.stderr).toBe(0); return r.stdout.trim() }
  run('init')
  const ids = { lib: run('repo', 'add', lib, '--name', 'lib'), app: run('repo', 'add', app, '--name', 'app') }
  for (const dir of [lib, app]) run('index', dir)
  run('workspace', 'add', 'shared', lib, app)
  return { d, ids, linked: run('workspace', 'link', 'shared'), appCommit: git(app, 'rev-parse', 'HEAD') }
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
})
