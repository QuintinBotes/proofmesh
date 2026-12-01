import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { Catalog } from '../src/meshstore/catalog.js'
import { snapshotFile } from '../src/meshstore/snapshot.js'
import { EvidenceStore } from '../src/evidence/store.js'
import { fillMetrics, METRICS } from '../src/indexer/metrics.js'
import { cli, copyTrackedFixture, expectedFor, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

type Row = { path: string; kind: string; name: string; line: number; metrics: number[] | 'not_available' }
const EXPECTED = (expectedFor('metrics') as { functions: Row[] }).functions
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
const index = (repo: string, env: Record<string, string> = {}, d = tmpDir()) => {
  if (!fs.existsSync(path.join(d, 'catalog.db'))) for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  const r = cli(['--data-dir', d, 'index', repo], env)
  expect(r.status, r.stderr).toBe(0)
  return d
}
/** Every function, method and constructor row, with its metrics as stored: null columns are not_available. */
const rows = (d: string): Row[] => withSnapshot(d, (db) => (db.prepare(`select f.path, s.kind, s.name, s.start_line as line, ${METRICS.map((m) => `s.${m}`).join(', ')} from symbol s join file f on f.id = s.file_id
    where s.kind in ('function', 'method', 'constructor') order by f.path, s.start_byte`).all() as Array<Record<string, string | number | null>>)
  .map((r) => ({ path: r.path as string, kind: r.kind as string, name: r.name as string, line: r.line as number, metrics: r.lines === null ? 'not_available' as const : METRICS.map((m) => r[m] as number) })))
const tierOf = (d: string, p: string) => withSnapshot(d, (db) => JSON.parse((db.prepare('select capabilities from file where path = ?').get(p) as { capabilities: string }).capabilities).tier as string)
type Sym = { id: string; name: string; path: string; metrics?: Record<string, number | string>; fan_in?: number; fan_out?: number }
const lean = (d: string, name: string, input: Record<string, unknown>) => String((tool(d, name, { ...input, envelope: 'lean' }) as { text?: string }).text)
const symbolNamed = (d: string, name: string, kinds?: string[]) => (tool(d, 'find_symbols', { text: name, ...(kinds ? { kinds } : {}), envelope: 'full' }).data.symbols as Sym[]).find((s) => s.name === name)!

let repo: string, d: string
beforeAll(() => {
  repo = copyTrackedFixture('metrics')
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'base')
  d = index(repo)
}, 240000)

describe('FR2300 FR2301 size and complexity on every function, method and constructor (fixtures/metrics)', () => {
  it('FR2300 every row has lines, statements, cyclomatic, max_nesting and params equal to the hand-counted values', () => {
    expect(rows(d)).toEqual(EXPECTED)
  })

  it('FR2301 a language with no metric mapping (Ruby), a method with no body and a function inside a parse error say not_available, never 0', () => {
    for (const name of ['settle', 'price', 'broken']) {
      const env = tool(d, 'get_symbol', { symbol_id: symbolNamed(d, name, ['function', 'method']).id, envelope: 'full' })
      expect((env.data.symbol as Sym).metrics).toEqual(Object.fromEntries(METRICS.map((m) => [m, 'not_available'])))
      expect(env.limitations).toContain('A metric is not_available where the language has no metric mapping (docs/proofmesh/languages.md), the declaration has no body, or the parser could not read it.')
    }
  })

  it('FR2302 get_symbol carries the metrics; a class carries none', () => {
    const id = symbolNamed(d, 'total').id
    expect((tool(d, 'get_symbol', { symbol_id: id, envelope: 'full' }).data.symbol as Sym).metrics).toEqual({ lines: 12, statements: 8, cyclomatic: 6, max_nesting: 2, params: 2 })
    expect(symbolNamed(d, 'Ledger').metrics).toBeUndefined()
  })

  it('FR2300 SC-003 the metrics are byte-identical across two builds of the same commit', () => {
    expect(rows(index(repo))).toEqual(rows(d))
  }, 240000)

  it('FR2300 the same functions analysed by the syntax tier and by the precise TypeScript and C# adapters have equal metrics', () => {
    const floor = index(repo, { PROOFMESH_TS_ADAPTER: '/nonexistent/adapter-typescript.mjs', PROOFMESH_CS_ADAPTER: '/nonexistent/Proofmesh.Adapter.CSharp.dll' })
    expect(tierOf(floor, 'src/billing.ts')).toBe('syntax')
    expect(tierOf(d, 'src/billing.ts')).toBe('precise:typescript')
    // The syntax tier declares no TypeScript constructor; every function both tiers declare is compared.
    const of = (dir: string) => new Map(rows(dir).filter((r) => /\.(ts|cs)$/.test(r.path)).map((r) => [`${r.path} ${r.name}`, r.metrics]))
    const precise = of(d), syntax = of(floor), both = [...syntax.keys()].filter((k) => precise.has(k))
    expect(both).toEqual(['cs/Rates.cs Rates', 'cs/Rates.cs Convert', 'src/billing.ts total', 'src/billing.ts label', 'src/use.ts report'])
    expect(both.map((k) => syntax.get(k))).toEqual(both.map((k) => precise.get(k)))
  }, 240000)
})

describe('FR2302 find_hubs ranks by one metric, with fan-in and fan-out; find_symbols rows carry the metrics', () => {
  type Hub = Sym & { cyclomatic?: number }
  const hubs = (input: Record<string, unknown>) => tool(d, 'find_hubs', { by: 'cyclomatic', ...input, envelope: 'full' })
  it('FR2302 by cyclomatic with min_fan_in keeps the functions something uses, most complex first', () => {
    expect((hubs({ min_fan_in: 1 }).data.hubs as Hub[]).map((h) => [h.name, h.cyclomatic, h.fan_in, h.fan_out])).toEqual([['total', 6, 1, 0], ['label', 4, 1, 2], ['constructor', 1, 1, 0]])
    expect(lean(d, 'find_hubs', { by: 'cyclomatic', min_fan_in: 1 })).toContain('total src/billing.ts:1 function fan_in=1 fan_out=0 cyclomatic=6\n')
  })

  it('FR2302 a generated file is ranked only with include_generated, and the answer says how many it left out', () => {
    const without = hubs({ top: 2 })
    expect((without.data.hubs as Hub[]).map((h) => h.name)).toEqual(['rate', 'Convert'])
    expect(without.limitations).toContain('1 generated file is left out of hubs; pass include_generated: true to list them.')
    expect((hubs({ top: 3, include_generated: true }).data.hubs as Hub[]).map((h) => h.name)).toEqual(['rate', 'Convert', 'Code'])
    // A function with no metric is never ranked.
    expect((hubs({ path_prefix: 'py/' }).data.hubs as Hub[]).map((h) => [h.name, h.cyclomatic])).toEqual([['rate', 9], ['deliver', 2], ['whole', 1], ['__init__', 1]])
  })

  it('FR2302 a find_symbols row of a function carries its metrics', () => {
    expect(symbolNamed(d, 'deliver').metrics).toEqual({ lines: 6, statements: 4, cyclomatic: 2, max_nesting: 2, params: 3 })
  })
})

describe('FR2303 get_overview rolls metrics up to files and directories', () => {
  it('FR2303 each child sums the lines of its outermost counted functions and gives the largest cyclomatic; none counted is not_available', () => {
    const children = (input: Record<string, unknown>) => (tool(d, 'get_overview', { ...input, include_metrics: true }).data.children as Array<{ key: string; name: string; metrics: unknown }>).map((c) => [c.name, c.metrics])
    expect(Object.fromEntries(children({}))).toEqual({
      cs: { lines: 22, max_cyclomatic: 8 }, go: { lines: 39, max_cyclomatic: 8 }, java: { lines: 17, max_cyclomatic: 6 }, py: { lines: 27, max_cyclomatic: 9 },
      rb: { lines: 'not_available', max_cyclomatic: 'not_available' }, rs: { lines: 17, max_cyclomatic: 7 }, src: { lines: 30, max_cyclomatic: 6 },
    })
    expect(children({ path: 'src/billing.ts' })).toEqual([['total', { lines: 12, max_cyclomatic: 6 }], ['Ledger', { lines: 'not_available', max_cyclomatic: 'not_available' }], ['constructor', { lines: 1, max_cyclomatic: 1 }], ['name', { lines: 'not_available', max_cyclomatic: 'not_available' }], ['label', { lines: 14, max_cyclomatic: 4 }]])
    expect(tool(d, 'get_overview', {}).data.children).not.toContainEqual(expect.objectContaining({ metrics: expect.anything() }))
  })
})

describe('FR2304 compare_snapshots and impact_completeness name changed metrics', () => {
  let base: string, head: string, baseSnapshot: string
  beforeAll(() => {
    base = git(repo, 'rev-parse', 'HEAD')
    baseSnapshot = withSnapshot(d, (db) => (db.prepare("select value from meta where key = 'snapshot_id'").get() as { value: string }).value)
    const file = path.join(repo, 'src/billing.ts')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("      throw new Error('negative')\n", "      if (item < -10) {\n        throw new Error('negative')\n      }\n"))
    git(repo, 'commit', '-qam', 'deeper')
    head = git(repo, 'rev-parse', 'HEAD')
    index(repo, {}, d)
    // impact_completeness answers from a snapshot of each commit; the CLI form builds both and waits.
    const r = cli(['--data-dir', d, 'completeness', repo, `${base}..${head}`])
    expect(r.status, r.stderr).toBe(1)
  }, 240000)

  it('FR2304 a function whose nesting grew is changed with the metrics that changed, both sides', () => {
    const changed = (tool(d, 'compare_snapshots', { base_snapshot_id: baseSnapshot, envelope: 'full' }).data.symbols as { changed: Array<{ name: string; what: string[]; metrics?: unknown }> }).changed
    expect(changed.find((c) => c.name === 'total')).toMatchObject({ what: expect.arrayContaining(['body', 'metrics']), metrics: { lines: { base: 12, head: 14 }, statements: { base: 8, head: 9 }, cyclomatic: { base: 6, head: 7 }, max_nesting: { base: 2, head: 3 } } })
  })

  it('FR2300 an index keeps the counts of files unchanged since the current snapshot and measures the rest; a file the process could not measure stays not_available', () => {
    const copy = path.join(tmpDir(), 'head.db')
    fs.copyFileSync(path.join(d, 'snapshots', `${withSnapshot(d, (db) => (db.prepare("select value from meta where key = 'snapshot_id'").get() as { value: string }).value)}.db`), copy)
    fs.chmodSync(copy, 0o644)
    const catalog = Catalog.open(d), baseFile = snapshotFile(catalog, catalog.snapshot(baseSnapshot)!)
    catalog.close()
    const db = new Database(copy), previous = new Database(baseFile, { readonly: true })
    try {
      db.exec(`update symbol set ${METRICS.map((m) => `${m} = null`).join(', ')}`)
      return fillMetrics(db, new EvidenceStore(d), previous, '/nonexistent/metrics.mjs').then((unmeasured) => {
        expect(unmeasured).toEqual(['src/billing.ts'])
        const kept = db.prepare('select f.path, s.name, s.lines from symbol s join file f on f.id = s.file_id where s.lines is not null order by f.path, s.start_byte').all() as Array<{ path: string; name: string; lines: number }>
        expect(kept.map((r) => [r.path, r.name, r.lines])).toEqual(EXPECTED.filter((r) => r.path !== 'src/billing.ts' && r.metrics !== 'not_available').map((r) => [r.path, r.name, (r.metrics as number[])[0]]))
      }).finally(() => { db.close(); previous.close() })
    } catch (e) { db.close(); previous.close(); throw e }
  })

  it('FR2304 impact_completeness names the changed symbols over a threshold that no test reaches', () => {
    const answer = (min: number) => tool(d, 'impact_completeness', { base, head, threshold: { metric: 'max_nesting', min }, envelope: 'full' })
    expect(answer(3).data.over_threshold).toEqual({ metric: 'max_nesting', min: 3, symbols: [{ key: expect.any(String), name: 'total', path: 'src/billing.ts', line: 1, value: 3 }] })
    expect((answer(4).data.over_threshold as { symbols: unknown[] }).symbols).toEqual([])
    expect(tool(d, 'impact_completeness', { base, head, envelope: 'full' }).data.over_threshold).toBeUndefined()
  }, 120000)
})

describe('FR2305 FR2306 raw measures, defined per language in docs/proofmesh/languages.md', () => {
  it('FR2306 the languages doc defines each metric and names each language that has a mapping', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'proofmesh', 'languages.md'), 'utf8')
    const section = doc.slice(doc.indexOf('## Function metrics'))
    for (const word of [...METRICS.map((m) => `\`${m}\``), 'TypeScript', 'Python', 'Go', 'Java', 'C#', 'Rust', 'not_available', 'no composite score']) expect(section, word).toContain(word)
  })
})

it('FR2308 every metrics requirement is in the specification and traced to this file, FR2307 to a manual check', () => {
  const spec = fs.readFileSync(path.join(ROOT, 'specs', '001-proofmesh-foundation', 'spec.md'), 'utf8')
  const trace = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8'))
  for (let id = 2300; id <= 2308; id++) {
    expect(spec).toContain(`- FR${id}:`)
    if (id === 2307) expect(trace.manual.FR2307).toMatch(/parity fixture/)
    else expect(trace.items[`FR${id}`]).toContain('packages/proofmesh/test/metrics.test.ts')
  }
})
