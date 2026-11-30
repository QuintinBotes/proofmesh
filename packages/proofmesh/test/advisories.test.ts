import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { readLockfile, readOsv } from '../src/cli/advisories.js'
import { affects, compareVersions } from '../src/query/advisories.js'
import { ROOT, cli, fixtureRepo, symbolId, tmpDir, tool } from './helpers.js'

// #246: OSV advisories a person imported, classed by what the code reaches (option A: import only; Proofmesh downloads nothing).
type Row = { id: string; package: { ecosystem: string; name: string; versions: string[] }; class: string; notes: string[]; via: string[]; evidence: Array<{ kind: string; path: string; line: number; name: string; symbol?: string; basis: string }>; path: { entry: { path: string; reason: string }; hops: Array<{ from: string; to: string; path: string; line: number }> } | null; stale: string | null }
const FIXTURE = path.join(ROOT, 'fixtures', 'advisories'), OSV = path.join(FIXTURE, 'osv.json')
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' })

let d: string, repo: string, added: string, before: unknown
const run = (...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const advisories = (input: Record<string, unknown> = {}) => tool(d, 'get_advisories', input)
const rows = (input: Record<string, unknown> = {}) => { const env = advisories(input); return [...(env.data.advisories as Row[]), ...(env.data.not_affected as Row[])] }
const one = (id: string, name?: string) => rows().find((r) => r.id === id && (!name || r.package.name === name))!

beforeAll(() => {
  repo = fs.realpathSync(tmpDir('pm-advisories-'))
  fs.cpSync(fixtureRepo('advisories'), repo, { recursive: true })
  for (const name of ['left-pad-x', 'color-x']) fs.cpSync(path.join(FIXTURE, 'packages', name), path.join(repo, 'web', 'node_modules', name), { recursive: true })
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n')
  git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base')
  d = tmpDir()
  run('init'); run('repo', 'add', repo)
  // With no import, answers are as before (SC-003): taken before the import to compare after it.
  run('index', repo)
  before = tool(d, 'analyze_impact', { subject_ids: [symbolId(d, 'web/src/main:clean')], envelope: 'full' }).data
  added = run('advisories', 'add', repo, OSV)
}, 120000)

describe('FR2160 to FR2166 OSV advisories classed by reachability (fixtures/advisories)', () => {
  it('FR2160 the import reads the OSV list and the npm lockfile, records the manifests\' and lockfile\'s hashes, and downloads nothing', () => {
    expect(added).toContain('Advisory file osv imported for')
    expect(added).toContain('7 advisories naming 6 packages; versions read from web/package-lock.json')
    expect(added).toContain('Proofmesh downloads nothing and holds no vulnerability database')
    expect(run('advisories', 'list', repo)).toMatch(/^osv .* 7 advisories, 1 lockfiles read/m)
    const env = advisories()
    expect(check('tools/get_advisories.data.schema.json', env.data)).toBeUndefined()
    expect(env.data.imports).toMatchObject([{ name: 'osv', advisories: 7, lockfiles: ['web/package-lock.json'], changed: [] }])
    expect(env.limitations.join('\n')).toContain('Proofmesh downloads nothing, holds no vulnerability database')
  })

  it('SC-003 with no import, an impact answer is as it was before any import', () => {
    run('advisories', 'remove', repo, 'osv')
    expect(JSON.stringify(tool(d, 'analyze_impact', { subject_ids: [symbolId(d, 'web/src/main:clean')], envelope: 'full' }).data)).toBe(JSON.stringify(before))
    expect(run('advisories', 'add', repo, OSV)).toContain('Advisory file osv imported for')
  })

  it('FR2161 FR2163 scenario 1: an advisory naming pad, at a version the lockfile\'s falls in, is reachable with the call site and the shortest path from an entry point', () => {
    const r = one('PMX-2026-0001')
    expect([r.class, r.package.versions, r.notes]).toEqual(['reachable', ['1.2.3'], []])
    expect(r.evidence).toEqual([{ kind: 'call', path: 'web/src/main.ts', line: 9, name: 'left-pad-x:pad', symbol: 'web/src/main:render', basis: 'observed' }])
    expect(r.path?.entry).toMatchObject({ path: 'web/src/main.ts', reason: 'not_imported' })
    expect(r.path?.hops.map((h) => `${h.from} -> ${h.to} ${h.path}:${h.line}`)).toEqual([
      'web/src/main -> web/src/main:main web/src/main.ts:16',
      'web/src/main:main -> web/src/main:render web/src/main.ts:13',
      'web/src/main:render -> left-pad-x:pad web/src/main.ts:9',
    ])
    expect(r.stale).toBeNull()
  })

  it('FR2162 scenario 2: an advisory whose affected function is never called is imported_not_called, with the import site', () => {
    const r = one('PMX-2026-0002')
    expect([r.class, r.path]).toEqual(['imported_not_called', null])
    expect(r.evidence).toEqual([{ kind: 'import', path: 'web/src/main.ts', line: 2, name: 'color-x', basis: 'observed' }])
  })

  it('FR2162 scenario 3: an advisory naming no symbols is package_used or package_unused and says no_symbols_in_advisory', () => {
    const used = one('PMX-2026-0003', 'golang.org/x/textx'), unused = one('PMX-2026-0003', 'example.com/yamlx')
    expect([used.class, used.notes, used.package.versions]).toEqual(['package_used', ['no_symbols_in_advisory'], ['v0.3.0']])
    expect(used.evidence).toEqual([{ kind: 'import', path: 'svc/main.go', line: 6, name: 'golang.org/x/textx/language', basis: 'observed' }])
    expect([unused.class, unused.notes]).toEqual(['package_unused', ['no_symbols_in_advisory']])
    expect(unused.evidence).toEqual([{ kind: 'manifest', path: 'svc/go.mod', line: 7, name: 'example.com/yamlx@v1.4.0', basis: 'observed' }])
  })

  it('FR2161 scenario 4: a package only in the lockfile is transitive_only, with the direct dependency that brings it, and calls inside dependencies are said to be unseen', () => {
    const r = one('PMX-2026-0004')
    expect([r.class, r.via, r.notes]).toEqual(['transitive_only', ['glob-x'], ['calls_inside_dependencies_not_seen']])
    expect(r.evidence).toEqual([{ kind: 'lockfile', path: 'web/package-lock.json', line: 28, name: 'minimatch-x@1.0.1', basis: 'observed' }])
    expect(advisories().limitations.join('\n')).toContain('does not see calls inside dependencies')
  })

  it('FR2161 scenario 5: a version outside the affected range is not_affected and listed apart', () => {
    const env = advisories()
    expect((env.data.not_affected as Row[]).map((r) => [r.id, r.class, r.notes])).toEqual([['PMX-2026-0005', 'not_affected', ['version_outside_range']]])
    expect((env.data.advisories as Row[]).map((r) => r.id)).not.toContain('PMX-2026-0005')
  })

  it('FR2165 edge cases: a call matched by name is possibly_reachable and inferred; an ecosystem with no reader is ecosystem_not_read; classes are exactly the eight', () => {
    const go = one('PMX-2026-0006')
    expect([go.class, go.path]).toEqual(['possibly_reachable', null])
    expect(go.evidence).toEqual([{ kind: 'call', path: 'svc/main.go', line: 10, name: 'golang.org/x/textx/language:Parse', symbol: 'svc/main:describe', basis: 'inferred' }])
    expect(one('PMX-2026-0007').class).toBe('ecosystem_not_read')
    const env = advisories()
    expect(env.data.totals).toEqual({ reachable: 1, possibly_reachable: 1, imported_not_called: 1, package_used: 1, package_unused: 1, transitive_only: 1, not_affected: 1, ecosystem_not_read: 1 })
    expect((env.data.advisories as Row[]).map((r) => r.class)).toEqual(['reachable', 'possibly_reachable', 'imported_not_called', 'package_used', 'package_unused', 'transitive_only', 'ecosystem_not_read'])
    // SC-002: no answer calls an advisory safe or unreachable.
    expect(JSON.stringify(env)).not.toMatch(/\bsafe\b|unreachable/i)
    expect(rows({ status: ['reachable', 'not_affected'] }).map((r) => r.id)).toEqual(['PMX-2026-0001', 'PMX-2026-0005'])
    expect(rows({ package: 'left-pad-x' }).map((r) => r.class)).toEqual(['reachable', 'not_affected'])
  })

  it('FR2164 analyze_impact and impact_completeness rows that call an affected symbol carry advisories=<n>', () => {
    const subject = symbolId(d, 'web/src/main:clean')
    const deps = tool(d, 'analyze_impact', { subject_ids: [subject], envelope: 'full' }).data.dependents as Array<{ qualified_name: string; advisories?: number }>
    expect(deps.find((r) => r.qualified_name === 'web/src/main:render')?.advisories).toBe(1)
    expect(deps.find((r) => r.qualified_name === 'web/src/main:main')?.advisories).toBeUndefined()
    expect((tool(d, 'analyze_impact', { subject_ids: [subject], envelope: 'lean' }) as unknown as { text: string }).text).toMatch(/^render web\/src\/main\.ts:9 depth=1 .*advisories=1$/m)
    fs.writeFileSync(path.join(repo, 'web', 'src', 'main.ts'), fs.readFileSync(path.join(repo, 'web', 'src', 'main.ts'), 'utf8').replace('s.trim()', 's.trim().toLowerCase()'))
    run('index', repo)
    // The CLI first: it indexes the base commit, which has no snapshot of its own yet, and prints the lean rows.
    // It exits 1: no test reaches the change.
    expect(cli(['--data-dir', d, 'completeness', repo, 'HEAD']).stdout).toMatch(/^ {2}calls render web\/src\/main\.ts:9 .*advisories=1$/m)
    const changed = tool(d, 'impact_completeness', { base: 'HEAD', envelope: 'full' }).data.changed as Array<{ name: string; dependents: Array<{ name: string; advisories?: number }> }>
    expect(changed.find((c) => c.name === 'clean')?.dependents.find((x) => x.name === 'render')?.advisories).toBe(1)
    expect((tool(d, 'impact_completeness', { base: 'HEAD', envelope: 'lean' }) as unknown as { text: string }).text).toMatch(/^ {2}calls render web\/src\/main\.ts:9 .*advisories=1$/m)
  })

  it('FR2160 scenario 6: a manifest changed after import makes the import stale until the file is imported again', () => {
    const pkg = path.join(repo, 'web', 'package.json')
    fs.writeFileSync(pkg, fs.readFileSync(pkg, 'utf8').replace('"glob-x": "^3.0.0",', '"glob-x": "^3.0.0",\n    "tiny-x": "1.0.0",'))
    run('index', repo)
    const env = advisories()
    expect(env.data.imports).toMatchObject([{ name: 'osv', changed: ['web/package.json'] }])
    expect((env.data.advisories as Row[]).every((r) => r.stale === 'advisories_stale:osv')).toBe(true)
    expect(env.limitations.join('\n')).toContain('Advisory file osv is stale (advisories_stale:osv): web/package.json changed since it was imported')
    run('advisories', 'add', repo, OSV)
    expect(advisories().data.imports).toMatchObject([{ changed: [] }])
  })

  it('FR2160 the file is data: one that is not OSV is refused and nothing is imported; osv-scanner output is read, once per advisory', () => {
    const dir = tmpDir('pm-osv-'), write = (name: string, value: unknown) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(value)); return f }
    const bad = cli(['--data-dir', d, 'advisories', 'add', repo, write('bad.json', [{ id: 'X-1', affected: [{ package: { ecosystem: 'npm' } }] }])])
    expect([bad.status, bad.stderr]).toEqual([1, expect.stringContaining('is not an OSV advisory file')])
    expect(cli(['--data-dir', d, 'advisories', 'add', repo, write('evil.json', [{ id: '../x' }])]).stderr).toContain('is not an OSV advisory file')
    expect(run('advisories', 'list', repo)).not.toMatch(/^(bad|evil) /m)
    const vuln = { id: 'X-2', affected: [{ package: { ecosystem: 'npm', name: 'a' }, versions: ['1.0.0'] }] }
    expect(readOsv(write('scan.json', { results: [{ packages: [{ package: { name: 'a' }, vulnerabilities: [vuln] }, { package: { name: 'b' }, vulnerabilities: [vuln] }] }] })).map((a) => a.id)).toEqual(['X-2'])
    expect(readLockfile(dir, 'scan.json')).toBe('only lockfileVersion 2 and 3, with a packages map, are read')
  })

  it('FR2161 versions: semantic order with prereleases and a v prefix, OSV range events, listed versions, and null where it cannot tell', () => {
    expect([compareVersions('1.2.3', '1.10.0'), compareVersions('v0.3.0', '0.3.0'), compareVersions('1.0.0-rc.1', '1.0.0'), compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10'), compareVersions('1.0.0', 'abc')]).toEqual([-1, 0, -1, -1, null])
    const range = (events: Array<Record<string, string>>, versions: string[] = []) => ({ ecosystem: 'npm', name: 'p', ranges: [{ type: 'SEMVER', events }], versions, imports: [] })
    expect(affects('1.2.3', range([{ introduced: '0' }, { fixed: '1.3.0' }]))).toBe(true)
    expect(affects('1.3.0', range([{ introduced: '0' }, { fixed: '1.3.0' }]))).toBe(false)
    expect(affects('2.1.0', range([{ introduced: '2.0.0' }, { last_affected: '2.1.0' }]))).toBe(true)
    expect(affects('2.1.1', range([{ introduced: '2.0.0' }, { last_affected: '2.1.0' }]))).toBe(false)
    expect(affects('3.0.0', range([{ introduced: '1.0.0' }, { fixed: '1.1.0' }, { introduced: '3.0.0' }]))).toBe(true)
    expect(affects('9.9.9', { ...range([]), ranges: [], versions: ['9.9.9'] })).toBe(true)
    expect(affects('1.0.0', { ...range([]), ranges: [{ type: 'GIT', events: [{ introduced: 'abc123' }] }] })).toBeNull()
  })
})
