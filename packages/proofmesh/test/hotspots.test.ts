import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, indexedDataDir, ROOT, tmpDir, tool } from './helpers.js'
// @ts-expect-error a plain ES module of the fixture, with no types
import { build, DOCS, FILES, HOTSPOT_FILES, HOTSPOT_SYMBOLS } from '../../../fixtures/history/build.mjs'

type Row = { id?: string; name?: string; path: string; line: number; commits: number; lines_added: number | null; lines_deleted: number | null; last_changed: string; dependents: number; renamed_from?: string }
type Answer = { level: string; hotspots: Row[]; history: { available: boolean; commit: string | null; window: unknown; commits_read: number; bulk_commits: number; shallow: boolean }; max_files_per_commit: number }

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
const hotspots = (d: string, input: Record<string, unknown> = {}) => tool(d, 'find_hotspots', input)
const rows = (d: string, input: Record<string, unknown> = {}) => (hotspots(d, input).data as Answer).hotspots
const symbols = (d: string, input: Record<string, unknown> = {}) => rows(d, { level: 'symbol', ...input }).map((r) => ({ name: r.name, path: r.path, commits: r.commits }))
const lean = (d: string, input: Record<string, unknown>) => (tool(d, 'find_hotspots', { ...input, envelope: 'lean' }) as { text?: string }).text!.split('\n').filter((l) => !l.startsWith('#'))
const idOf = (d: string, name: string) => (tool(d, 'find_symbols', { text: name }).data as { symbols: Array<{ id: string; name: string }> }).symbols.find((s) => s.name === name)!.id

describe('FR2000 FR2001 FR2002 FR2003 FR2004 find_hotspots: the files and symbols that change most, from git history (fixtures/history)', () => {
  let d: string, repo: string
  beforeAll(async () => {
    repo = tmpDir('pm-history-')
    build(repo)
    d = (await indexedDataDir(repo)).dataDir
  }, 180000)

  it('scenario 1 and SC-001: every file row has the declared commits, lines, last change and dependents, ordered by commits, then path', () => {
    const env = hotspots(d)
    expect((env.data as Answer).hotspots).toEqual(HOTSPOT_FILES)
    expect((env.data as Answer).history).toMatchObject({ available: true, window: { days: 365 }, commits_read: 28, bulk_commits: 1, shallow: false })
    expect(env.limitations.join('\n')).toMatch(/Counted from 28 commits along the first-parent line back from [0-9a-f]{12} over a window of 365 days/)
    expect(env.limitations.join('\n')).toContain('1 commit touching more than 100 files was skipped.')
  })

  it('scenario 2 and SC-001 (FR2003): symbol rows count a commit only when it changes a line inside the symbol; discount, which commit 23 only shifted, counts 2', () => {
    expect(symbols(d)).toEqual(HOTSPOT_SYMBOLS)
    const discount = rows(d, { level: 'symbol' }).find((r) => r.name === 'discount')!
    expect(discount).toMatchObject({ line: 6, commits: 2, lines_added: 4, lines_deleted: 1, last_changed: '2026-01-24T12:00:00.000Z', dependents: 0 })
  })

  it('scenario 3 (FR2004): a renamed file counts the commits made under its old path and says renamed_from', () => {
    expect(rows(d).find((r) => r.path === 'src/serializer.ts')).toMatchObject({ commits: 5, renamed_from: 'src/legacy.ts' })
    expect(rows(d).some((r) => r.path === 'src/legacy.ts')).toBe(false)
  })

  it('merges count once, by their diff against the first parent: format.ts once for merge 28, never for commit 26; merge 30 changes nothing', () => {
    expect(rows(d).find((r) => r.path === 'src/format.ts')).toMatchObject({ commits: 1, last_changed: '2026-01-28T12:00:00.000Z' })
    expect(rows(d).find((r) => r.path === 'src/config.ts')).toMatchObject({ commits: 1, last_changed: '2026-01-27T12:00:00.000Z' })
  })

  it('#429 code_only leaves out files with no symbols', () => {
    expect(rows(d).some((r) => r.path === 'README.md')).toBe(true)
    expect(rows(d, { code_only: true }).some((r) => r.path === 'README.md')).toBe(false)
  })

  it('lean rows are <name> <path>:<line> commits=<n> dependents=<n>', () => {
    expect(lean(d, {}).slice(0, 2)).toEqual(['db/schema.sql:1 commits=10 dependents=0', 'src/model.ts:1 commits=10 dependents=1'])
    expect(lean(d, { level: 'symbol' })[0]).toBe('modelRevision src/model.ts:2 commits=10 dependents=0')
  })

  it('FR2002: window counts commits or days back from the snapshot commit; path_prefix, max_files_per_commit and max_rows narrow or widen the rows', () => {
    // The five newest on the first-parent line are 30, 28, 27, 25 (bulk) and 24.
    const five = hotspots(d, { window: { commits: 5 } }).data as Answer
    expect(five.history).toMatchObject({ commits_read: 5, window: { commits: 5 } })
    expect(five.hotspots.find((r) => r.path === 'src/pricing.ts')).toMatchObject({ commits: 2 })
    // Five days back from 2026-01-30 reach commit 25: 25, 27, 28 and 30.
    expect((hotspots(d, { window: { days: 5 } }).data as Answer).history.commits_read).toBe(4)
    expect(rows(d, { path_prefix: 'test/' }).map((r) => r.path)).toEqual(['test/model.test.ts'])
    const all = rows(d, { max_files_per_commit: 101, limits: { max_rows: 200 } })
    expect(all.find((r) => r.path === 'src/pricing.ts')).toMatchObject({ commits: 5 })
    expect(all.filter((r) => (DOCS as string[]).includes(r.path))).toHaveLength(100)
    const page = hotspots(d, { limits: { max_rows: 2 } })
    expect((page.data as Answer).hotspots.map((r) => r.path)).toEqual(['db/schema.sql', 'src/model.ts'])
    expect(page.completion).toMatchObject({ total: HOTSPOT_FILES.length, stop_reasons: ['max_rows'] })
    expect((hotspots(d, { limits: { max_rows: 2 }, cursor: page.completion.next_cursor }).data as Answer).hotspots.map((r) => r.path)).toEqual(['src/types.ts', 'src/serializer.ts'])
  })

  it('FR2005: get_symbol and find_hubs rows carry commits in the full envelope only', () => {
    const id = idOf(d, 'discount')
    expect((tool(d, 'get_symbol', { symbol_id: id }).data as { symbol: { commits?: number } }).symbol.commits).toBe(2)
    expect('commits' in (tool(d, 'get_symbol', { symbol_id: id, envelope: 'compact' }).data as { symbol: object }).symbol).toBe(false)
    const hubs = (tool(d, 'find_hubs', {}).data as { hubs: Array<{ name: string; commits?: number }> }).hubs
    expect(hubs.find((h) => h.name === 'model')).toMatchObject({ commits: 1 })
    expect((tool(d, 'find_hubs', { envelope: 'compact' }).data as { hubs: object[] }).hubs.every((h) => !('commits' in h))).toBe(true)
  })

  it('FR2006: proofmesh hotspots prints the same rows, and --level symbol --json the answer', () => {
    const text = cli(['--data-dir', d, 'hotspots', repo])
    expect(text.status).toBe(0)
    expect(text.stdout.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(lean(d, {}))
    const json = cli(['--data-dir', d, 'hotspots', repo, '--level', 'symbol', '--json'])
    expect(json.status).toBe(0)
    expect((JSON.parse(json.stdout).data as Answer).hotspots).toEqual(rows(d, { level: 'symbol' }))
    expect(cli(['--data-dir', d, 'hotspots', repo, '--level', 'line']).status).toBe(1)
  })

  it('scenario 4 and SC-002: the window ends at the snapshot\'s commit, so commits made since, on another branch a day later, change no byte', () => {
    // Each run is a new process, so no cache answers; only query_id, which names each query, differs.
    const answers = () => ['file', 'symbol'].map((level) => cli(['--data-dir', d, 'hotspots', repo, '--level', level, '--json']).stdout.replace(/"query_id": "q_[0-9a-z]+"/, ''))
    const before = answers()
    git(repo, 'checkout', '-q', '-b', 'later')
    fs.appendFileSync(path.join(repo, 'src/model.ts'), '// later\n')
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qam', 'later'], { cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-31T12:00:00Z', GIT_COMMITTER_DATE: '2026-01-31T12:00:00Z' } })
    git(repo, 'checkout', '-q', 'main')
    expect(answers()).toEqual(before)
  })

  it('find_hotspots is in the extra profile with capability read', () => {
    const t = (tool(d, 'list_queries').data as { tools: Array<{ name: string; profile: string; capability: string }> }).tools.find((x) => x.name === 'find_hotspots')
    expect(t).toMatchObject({ profile: 'extra', capability: 'read' })
  })
})

describe('FR2000 FR2003 a snapshot with uncommitted edits: history ends at its commit', () => {
  it('lines never committed count for nothing, and committed symbols keep their counts though uncommitted lines moved them', async () => {
    const repo = tmpDir('pm-history-')
    build(repo)
    const file = path.join(repo, 'src/pricing.ts'), text = fs.readFileSync(file, 'utf8')
    // A new function above price and an edit inside discount, neither committed.
    fs.writeFileSync(file, text.replace('export function price', 'export function tax(n: number): number {\n  return n / 10\n}\nexport function price').replace('n - 2', 'n - 3'))
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'src/format.ts linguist-generated\n')
    const d = (await indexedDataDir(repo)).dataDir
    const pricing = rows(d, { level: 'symbol', path_prefix: 'src/pricing.ts' })
    expect(pricing.map((r) => ({ name: r.name, line: r.line, commits: r.commits }))).toEqual([{ name: 'price', line: 5, commits: 3 }, { name: 'discount', line: 9, commits: 2 }])
    expect(hotspots(d).limitations.join('\n')).toContain('edits the snapshot holds that were never committed are not counted')
    // A generated file is left out unless asked for, as in find_hubs.
    expect(rows(d).some((r) => r.path === 'src/format.ts')).toBe(false)
    expect(hotspots(d).limitations.join('\n')).toContain('1 generated file is left out of hotspots')
    expect(rows(d, { include_generated: true }).find((r) => r.path === 'src/format.ts')).toMatchObject({ commits: 1, generated: true })
  }, 180000)
})

describe('FR2000 scenario 5: without full history the answer says so, never zero counts as fact', () => {
  it('a root that is not a git working tree: no rows and no_history', async () => {
    const repo = tmpDir('pm-history-'), copy = tmpDir('pm-nogit-')
    build(repo)
    for (const f of FILES as string[]) { fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true }); fs.copyFileSync(path.join(repo, f), path.join(copy, f)) }
    const d = (await indexedDataDir(copy)).dataDir
    const env = hotspots(d, { level: 'symbol' })
    expect((env.data as Answer).hotspots).toEqual([])
    expect((env.data as Answer).history).toMatchObject({ available: false, commits_read: 0 })
    expect(env.limitations.join('\n')).toMatch(/^no_history: /m)
    // get_symbol leaves commits out rather than saying 0.
    expect('commits' in (tool(d, 'get_symbol', { symbol_id: idOf(d, 'discount') }).data as { symbol: object }).symbol).toBe(false)
  }, 180000)

  it('a shallow clone of one commit: the history it has, and history_shallow', async () => {
    const repo = tmpDir('pm-history-'), clone = path.join(tmpDir('pm-shallow-'), 'clone')
    build(repo)
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, clone])
    const d = (await indexedDataDir(clone)).dataDir
    // The one commit holds every file as added: 112 files, a bulk commit unless the cap is raised.
    const env = hotspots(d, { max_files_per_commit: 200, limits: { max_rows: 200 } })
    expect((env.data as Answer).history).toMatchObject({ available: true, shallow: true, commits_read: 1 })
    expect((env.data as Answer).hotspots.every((r) => r.commits === 1)).toBe(true)
    expect((env.data as Answer).hotspots).toHaveLength(FILES.length + DOCS.length)
    expect(env.limitations.join('\n')).toMatch(/^history_shallow: /m)
  }, 180000)
})

describe('FR2007 traceability', () => {
  it('FR2000 to FR2006 each have a spec line and a traceability entry naming this test', () => {
    const spec = fs.readFileSync(path.join(ROOT, 'specs', '001-proofmesh-foundation', 'spec.md'), 'utf8')
    const items = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')).items as Record<string, string[]>
    for (let n = 2000; n <= 2007; n++) {
      expect(spec, `FR${n}`).toMatch(new RegExp(`^- FR${n}: MUST `, 'm'))
      expect(items[`FR${n}`], `FR${n}`).toContain('packages/proofmesh/test/hotspots.test.ts')
    }
  })
})
