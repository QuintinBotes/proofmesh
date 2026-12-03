import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { PathScope, normalizeScope } from '../src/indexer/scope.js'
import { cli, tmpDir, tool, withSnapshot } from './helpers.js'

// #886: a person chooses which paths of a repository are indexed, with `repo config --include/--exclude/--clear` or a .proofmesh/config file.
// FR9541 is the traceability entry and changelog line of FR9530 to FR9540. The repository is synthetic: two services, a shared library, and two
// directories that are noise to the graph.
const files: Record<string, string> = {
  'tsconfig.json': '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true }, "include": ["services", "libs", "legacy", "samples"] }',
  'package.json': '{ "name": "mono", "version": "1.0.0" }',
  'libs/shared.ts': 'export function shared(): number { return 1 }\nexport function neverCalled(): number { return 2 }\n',
  'services/a/src/a.ts': "import { shared } from '../../../libs/shared'\nexport function alpha(): number { return shared() }\n",
  'services/b/src/b.ts': 'export function beta(): number { return 2 }\n',
  'legacy/old.ts': "import { shared } from '../libs/shared'\nexport function oldFn(): number { return shared() }\n",
  'samples/demo.ts': 'export function demo(): number { return 3 }\n',
}
let repo: string, d: string, id: string, unscoped: string
const names = (text: string) => ((tool(d, 'find_symbols', { text, envelope: 'compact' }).data as { symbols: Array<{ name: string }> }).symbols).map((s) => s.name)
const scoped = (...args: string[]) => { const r = cli(['--data-dir', d, 'repo', 'config', id, ...args]); expect(r.status, r.stderr).toBe(0); return r }
const index = async () => indexRepository(d, id)
const files_ = () => withSnapshot(d, (db) => Object.fromEntries((db.prepare('select path, disposition, disposition_detail as detail from file').all() as Array<{ path: string; disposition: string; detail: string | null }>).map((f) => [f.path, `${f.disposition}${f.detail ? ':' + f.detail : ''}`])))

beforeAll(async () => {
  repo = tmpDir('pm-scope-')
  for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
  d = tmpDir()
  initDataDir(d)
  const catalog = Catalog.open(d)
  id = catalog.addRepository(repo).id
  catalog.close()
}, 60000)
afterAll(() => { fs.rmSync(repo, { recursive: true, force: true }) })

describe('FR9530 FR9531 a scope is stored with repo config and applied at discovery', () => {
  it('FR9530 an unscoped index reads every path and its snapshot holds no scope', async () => {
    unscoped = (await index()).snapshotId
    expect(names('o')).toEqual(expect.arrayContaining(['oldFn', 'demo']))
    expect(tool(d, 'workspace_status', { envelope: 'full' }).data.analysis).toBeDefined()
    expect(JSON.stringify(withSnapshot(d, (db) => db.prepare("select value from meta where key = 'analysis_config'").get()))).not.toContain('scope')
  }, 120000)

  it('FR9531 --include and --exclude store the scope; a directory outside it is one excluded entry, config:include or config:exclude, and nothing in it is read', async () => {
    scoped('--include', 'services/**', '--include', 'libs', '--exclude', 'services/b', '--exclude', 'samples')
    const r = await index()
    expect(r.status).toBe('published')
    expect(r.snapshotId).not.toBe(unscoped)
    const f = files_()
    expect(f['legacy/']).toBe('excluded_by_rule:config:include')
    expect(f['samples/']).toBe('excluded_by_rule:config:exclude')
    expect(f['services/b/']).toBe('excluded_by_rule:config:exclude')
    expect(f['services/a/src/a.ts']).toBe('indexed')
    expect(f['libs/shared.ts']).toBe('indexed')
    expect(names('o')).not.toContain('oldFn')
    expect(names('b')).not.toContain('beta')
    expect(names('alpha')).toEqual(['alpha'])
    const census = tool(d, 'workspace_status', { envelope: 'full', limits: { max_bytes: 200000 } }).data.languages as Array<{ language: string; extension?: string; files: number; excluded: Record<string, number> }>
    const rows = census.filter((c) => c.extension === '(out-of-scope directory)')
    expect(rows.reduce((n, c) => n + c.files, 0)).toBe(3)
    expect(rows.map((c) => c.excluded)).toEqual([{ 'config:exclude': 2, 'config:include': 1 }])
  }, 120000)

  it('FR9532 an include names the code to read: root manifests and configuration still resolve it, and a file outside it is excluded by config:include', async () => {
    scoped('--include', 'libs/**')
    await index()
    const f = files_()
    expect(f['tsconfig.json']).toBe('indexed')
    expect(f['package.json']).toBe('indexed')
    expect(f['libs/shared.ts']).toBe('indexed')
    expect(f['services/']).toBe('excluded_by_rule:config:include')
  }, 120000)
})

describe('FR9533 FR9534 FR9535 a scoped snapshot says so in every answer and its scope is part of identity', () => {
  it('FR9533 every answer from a scoped snapshot names the scope, compact and lean included; find_unused says callers outside it were not read', async () => {
    scoped('--exclude', 'legacy')
    await index()
    for (const envelope of ['full', 'compact', 'lean'] as const) {
      const a = tool(d, 'find_symbols', { text: 'shared', envelope })
      const said = envelope === 'lean' ? ((a as { text?: string }).text as string) : a.limitations.join('\n')
      expect(said, envelope).toMatch(/Scoped index \(exclude legacy\)/)
      expect(said, envelope).toMatch(/"none" never covers them/)
    }
    const unused = tool(d, 'find_unused', { envelope: 'full' })
    expect(unused.limitations.join('\n')).toMatch(/This snapshot is scoped: callers, importers and references in paths outside the scope were not read/)
    expect(tool(d, 'workspace_status', { envelope: 'full' }).data).toMatchObject({ analysis: { config: { scope: { include: [], exclude: ['legacy'] } } } })
  }, 120000)

  it('FR9534 changing the scope is a different snapshot, the same scope is unchanged, and --clear returns to the unscoped snapshot', async () => {
    const before = (await index()).snapshotId
    expect((await index()).status).toBe('unchanged')
    scoped('--exclude', 'legacy', '--exclude', 'samples')
    const changed = await index()
    expect(changed.status).toBe('published')
    expect(changed.snapshotId).not.toBe(before)
    scoped('--clear')
    // The identity is the unscoped snapshot's again, so that snapshot is the answer.
    expect(await index()).toMatchObject({ snapshotId: unscoped, status: 'unchanged' })
    expect(files_()['legacy/old.ts']).toBe('indexed')
    expect(tool(d, 'find_symbols', { text: 'shared', envelope: 'full' }).limitations.join('\n')).not.toMatch(/Scoped index/)
  }, 180000)

  it('FR9535 a file inside an excluded path changing does not make the scoped snapshot stale', async () => {
    scoped('--exclude', 'legacy')
    await index()
    fs.writeFileSync(path.join(repo, 'legacy/old.ts'), 'export function changed(): number { return 9 }\n')
    expect(tool(d, 'workspace_status', { freshness: 'strict' }).freshness).toMatchObject({ mode: 'strict', status: 'current' })
    fs.writeFileSync(path.join(repo, 'libs/shared.ts'), 'export function shared(): number { return 5 }\n')
    expect(() => tool(d, 'workspace_status', { freshness: 'strict' })).toThrow(/working tree differs/)
    await index()
    scoped('--clear')
  }, 180000)
})

describe('FR9536 FR9537 .proofmesh/config holds the scope a team shares; a stored scope replaces it', () => {
  it('FR9536 a tree with .proofmesh/config is scoped by it, and editing it indexes again', async () => {
    fs.mkdirSync(path.join(repo, '.proofmesh'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.proofmesh/config'), 'exclude:\n  - samples\n')
    await index()
    expect(files_()['samples/']).toBe('excluded_by_rule:config:exclude')
    const first = (await index()).snapshotId
    fs.writeFileSync(path.join(repo, '.proofmesh/config'), 'exclude:\n  - samples\n  - legacy\n')
    const second = await index()
    expect(second.snapshotId).not.toBe(first)
    expect(files_()['legacy/']).toBe('excluded_by_rule:config:exclude')
  }, 180000)

  it('FR9537 a scope stored with repo config replaces the file, a file that is not valid is refused naming it, and the scope file itself is not indexed as code', async () => {
    scoped('--exclude', 'libs')
    await index()
    const f = files_()
    expect(f['libs/']).toBe('excluded_by_rule:config:exclude')
    expect(f['samples/demo.ts']).toBe('indexed')
    expect(f['.proofmesh/config']).toMatch(/^unsupported/)
    scoped('--clear')
    fs.writeFileSync(path.join(repo, '.proofmesh/config'), 'exclude: [ "../up" ]\n')
    await expect(index()).rejects.toThrow(/\.proofmesh\/config exclude: invalid path glob/)
    fs.writeFileSync(path.join(repo, '.proofmesh/config'), 'include: [a]\nbogus: 1\n')
    await expect(index()).rejects.toThrow(/unknown key bogus/)
    fs.rmSync(path.join(repo, '.proofmesh'), { recursive: true })
  }, 180000)
})

describe('FR9538 FR9539 FR9540 globs', () => {
  const scope = (include: string[], exclude: string[] = []) => new PathScope(normalizeScope({ include, exclude }, 'test'))
  it('FR9538 an exclude without a slash names a file or directory at any depth; one with a slash starts at the root; a directory takes everything in it', () => {
    const s = scope([], ['legacy', '*.gen.ts', 'apps/*/dist', 'docs/**/draft?.md'])
    expect(s.file('legacy/a.ts')).toBe('config:exclude')
    expect(s.file('x/y/legacy/a.ts')).toBe('config:exclude')
    expect(s.file('src/a.gen.ts')).toBe('config:exclude')
    expect(s.file('apps/web/dist/main.js')).toBe('config:exclude')
    expect(s.file('apps/web/src/dist.ts')).toBeUndefined()
    expect(s.file('other/apps/web/dist/main.js')).toBeUndefined()
    expect(s.file('docs/a/b/draft1.md')).toBe('config:exclude')
    expect(s.file('docs/draft12.md')).toBeUndefined()
    expect(s.dir('x/legacy')).toBe('config:exclude')
    expect(s.dir('src')).toBeUndefined()
  })

  it('FR9538 an include always starts at the root, so a plain name is that directory only', () => {
    const s = scope(['libs'])
    expect(s.file('libs/a.ts')).toBeUndefined()
    expect(s.file('apps/libs/a.ts')).toBe('config:include')
    expect(s.dir('apps')).toBe('config:include')
  })

  it('FR9539 an include reaches a file when it or a directory above it matches, and a directory is walked only when something inside could match', () => {
    const s = scope(['services/payments/**', 'libs'], ['services/payments/fixtures'])
    expect(s.file('services/payments/src/a.ts')).toBeUndefined()
    expect(s.file('libs/x/y.ts')).toBeUndefined()
    expect(s.file('services/billing/a.ts')).toBe('config:include')
    expect(s.file('services/payments/fixtures/a.ts')).toBe('config:exclude')
    expect(s.dir('services')).toBeUndefined()
    expect(s.dir('services/billing')).toBe('config:include')
    expect(s.dir('apps')).toBe('config:include')
    expect(s.dir('legacy')).toBe('config:include')
    expect(s.dir('.proofmesh')).toBeUndefined()
    // A glob that starts with ** can match anywhere, so every directory is walked.
    const any = scope(['**/api/*.ts'])
    expect(any.dir('apps/web')).toBeUndefined()
    expect(any.file('apps/web/api/routes.ts')).toBeUndefined()
    expect(any.file('apps/web/api/deep/routes.ts')).toBe('config:include')
  })

  it('FR9540 a glob with ./, a leading or trailing slash is canonical; negation, classes, braces, .. and a partial ** are refused with the glob named', () => {
    expect(normalizeScope({ include: ['./a/b/', '/c', 'a/b'] }, 't')).toEqual({ include: ['a/b', 'c'], exclude: [] })
    for (const g of ['!a', 'a/[bc]', '{a,b}', '../a', 'a/**b', '', 'a//b']) expect(() => normalizeScope({ exclude: [g] }, 't'), g).toThrow(/invalid path glob|only \*, \*\* and \? are wildcards|whole path segment/)
    const r = cli(['--data-dir', d, 'repo', 'config', id, '--include', '../x'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/repo config include: invalid path glob "..\/x"/)
    expect(cli(['--data-dir', d, 'repo', 'config', id, '--clear', '--include', 'a']).status).not.toBe(0)
  })
})
