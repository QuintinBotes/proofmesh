// Documentation comments on symbols, with a deprecated role (#263): fixtures/doc-comments, FR2340 to FR2349.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { check } from '../src/core/schemas.js'
import { docComment, SUMMARY_MAX } from '../src/indexer/doc-comments.js'
import { runTool } from '../src/query/tools.js'
import { cli, ROOT, tmpDir, tool, withSnapshot } from './helpers.js'

const FIXTURE = path.join(ROOT, 'fixtures', 'doc-comments')
type Sym = { symbol: string; doc: [number, number] | null; summary: string | null; deprecated: string | null }
type Ref = { path: string; line: number; text: string; from: string; to: string }
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'expected.json'), 'utf8')) as { symbols: Sym[]; references: Ref[] }

let d: string, repo: string
const index = (dir = d, root = repo) => { const r = cli(['--data-dir', dir, 'index', root]); expect(r.status, r.stderr).toBe(0) }
const register = (dir: string, root: string) => { for (const args of [['init'], ['repo', 'add', root]]) { const r = cli(['--data-dir', dir, ...args]); expect(r.status, r.stderr).toBe(0) } }

beforeAll(() => {
  repo = fs.realpathSync(tmpDir('pm-doc-comments-'))
  fs.cpSync(path.join(FIXTURE, 'repo'), repo, { recursive: true })
  d = tmpDir()
  register(d, repo)
  index()
}, 240000)

const id = (q: string) => withSnapshot(d, (db) => (db.prepare('select id from symbol where qualified_name = ?').get(q) as { id: string }).id)
const full = (name: string, input: Record<string, unknown>) => {
  const env = tool(d, name, { ...input, envelope: 'full' })
  expect(check(`tools/${name}.data.schema.json`, env.data), name).toBeUndefined()
  return env
}
const lean = (name: string, input: Record<string, unknown>) => runTool(d, name, { ...input, envelope: 'lean' }).text!

describe('FR2340 FR2343 FR2348 SC-001 every documentation range, summary and deprecated role equals expected.json', () => {
  it('SC-001 the six languages attach as languages.md says: directly above, past decorators and attributes, a Python docstring inside; a blank line, a licence header and Lua attach nothing', () => {
    const got = withSnapshot(d, (db) => EXPECTED.symbols.map(({ symbol }) => {
      const s = db.prepare(`select s.roles, e.start_line, e.end_line, json_extract(s.detail, '$.doc.summary') as summary, json_extract(s.detail, '$.deprecated') as message
        from symbol s left join evidence e on e.id = json_extract(s.detail, '$.doc.evidence_id') where s.qualified_name = ?`).get(symbol) as { roles: string | null; start_line: number | null; end_line: number | null; summary: string | null; message: string | null } | undefined
      if (!s) return { symbol, missing: true }
      return { symbol, doc: s.start_line === null ? null : [s.start_line, s.end_line], summary: s.summary, deprecated: s.roles?.includes('"deprecated"') ? (s.message ?? '') : null }
    }))
    expect(got).toEqual(EXPECTED.symbols)
  })

  it('FR2340 the comment is an evidence range of the documentation extractor, and its text is not copied into the snapshot', () => {
    withSnapshot(d, (db) => {
      const docs = db.prepare(`select e.extractor, e.source_kind, s.detail from symbol s join evidence e on e.id = json_extract(s.detail, '$.doc.evidence_id')`).all() as Array<{ extractor: string; source_kind: string; detail: string }>
      expect(docs.length).toBe(EXPECTED.symbols.filter((s) => s.doc).length)
      for (const r of docs) {
        expect([r.extractor, r.source_kind]).toEqual(['doc-comments', 'declaration'])
        expect(Object.keys((JSON.parse(r.detail) as { doc: object }).doc).sort()).toEqual(expect.arrayContaining(['evidence_id']))
        expect(r.detail).not.toContain('@param')
      }
    })
  })

  it('FR2340 a long first sentence is bounded, with an ellipsis', () => {
    const text = `/** ${'Counts every entry '.repeat(30)}twice. */\nfunction f() {}\n`
    const summary = docComment('typescript', text, text.indexOf('function'), text.length)!.doc!.summary!
    expect(summary.length).toBe(SUMMARY_MAX)
    expect(summary.endsWith('…')).toBe(true)
  })
})

describe('FR2341 scenario 1: get_symbol answers the summary, and with include doc the whole comment within max_bytes', () => {
  it('FR2341 a decorated TypeScript method answers its JSDoc summary and the comment evidence', () => {
    const doc = (full('get_symbol', { symbol_id: id('src/ledger:Ledger.post') }).data.symbol as { doc: Record<string, unknown> }).doc
    expect(doc).toMatchObject({ summary: 'Posts an entry to the ledger.', start_line: 15, end_line: 18 })
    expect(doc.lines).toBeUndefined()
    expect(lean('get_symbol', { symbol_id: id('src/ledger:Ledger.post') })).toContain('doc="Posts an entry to the ledger."')
  })

  it('FR2341 include doc answers the whole comment as written, and a smaller max_bytes cuts its lines from the end', () => {
    const written = fs.readFileSync(path.join(repo, 'src/ledger.ts'), 'utf8').split('\n').slice(14, 18).join('\n').trimStart().split('\n')
    const env = full('get_symbol', { symbol_id: id('src/ledger:Ledger.post'), include: 'doc' })
    expect((env.data.symbol as { doc: { lines: string[] } }).doc.lines).toEqual(written)
    expect(env.evidence_ids).toContain((env.data.symbol as { doc: { evidence_id: string } }).doc.evidence_id)
    const cut = full('get_symbol', { symbol_id: id('src/ledger:Ledger.post'), include: 'doc', limits: { max_bytes: Buffer.byteLength(JSON.stringify(env)) - 40 } })
    const lines = (cut.data.symbol as { doc: { lines: string[] } }).doc.lines
    expect(lines.length).toBeLessThan(written.length)
    expect(lines).toEqual(written.slice(0, lines.length))
    expect(cut.completion.stop_reasons).toContain('max_bytes')
  })
})

describe('FR2340 scenario 2: a Python docstring inside the body is the documentation range', () => {
  it('FR2340 Basket.sum documents itself with the docstring inside its span, past its decorator', () => {
    const s = full('get_symbol', { symbol_id: id('py/basket:Basket.sum') }).data.symbol as { start_line: number; end_line: number; doc: { start_line: number; summary: string } }
    expect(s.doc.start_line).toBeGreaterThan(s.start_line)
    expect(s.doc.start_line).toBeLessThanOrEqual(s.end_line)
    expect(s.doc.summary).toBe('Sums the basket.')
  })
})

describe('FR2343 scenario 3: Java @deprecated, C# [Obsolete] and Rust #[deprecated] give the deprecated role, naming the replacement', () => {
  for (const [symbol, message] of [['shop.Billing.sum', 'use Billing#total instead'], ['Shop.PriceBook.Find', 'use Lookup'], ['rust/src/lib:scale', 'use times']] as const) {
    it(`FR2343 ${symbol}`, () => {
      const s = full('get_symbol', { symbol_id: id(symbol) }).data.symbol as { roles: string[]; deprecated: string }
      expect(s.roles).toContain('deprecated')
      expect(s.deprecated).toBe(message)
      expect(lean('get_symbol', { symbol_id: id(symbol) })).toContain(`deprecated=${JSON.stringify(message)}`)
    })
  }

  it('FR2343 a deprecated symbol is no test: a file holding one still decides test code by its path', () => {
    const roles = full('find_symbols', { text: 'refund' }).data.symbols as Array<{ qualified_name: string; roles?: string[] }>
    expect(roles.find((s) => s.qualified_name === 'src/ledger:Ledger.refund')?.roles).toEqual(['deprecated'])
  })
})

describe('FR2344 scenario 4: relationship, impact and path rows that end at a deprecated symbol carry a deprecated tag', () => {
  it('FR2344 get_relationships: the call from undo to Ledger.refund is tagged, and the call to Ledger.post is not', () => {
    const rows = full('get_relationships', { subject_id: id('src/ledger:undo'), direction: 'out' }).data.relationships as Array<{ other: { qualified_name: string }; deprecated?: true }>
    expect(rows.map((r) => [r.other.qualified_name, r.deprecated ?? false])).toEqual([['src/ledger:Ledger.refund', true]])
    expect(lean('get_relationships', { subject_id: id('src/ledger:undo'), direction: 'out' })).toMatch(/^Ledger\.refund src\/ledger\.ts:46 deprecated$/m)
    const callers = full('get_relationships', { subject_id: id('src/ledger:Ledger.refund'), direction: 'out' }).data.relationships as Array<{ other: { qualified_name: string }; deprecated?: true }>
    expect(callers.map((r) => [r.other.qualified_name, r.deprecated ?? false])).toEqual([['src/ledger:Ledger.post', false]])
  })

  it('FR2344 analyze_impact: the deprecated dependent is tagged', () => {
    const rows = full('analyze_impact', { subject_ids: [id('src/ledger:Ledger.post')] }).data.dependents as Array<{ qualified_name: string; deprecated?: true }>
    expect(rows.find((r) => r.qualified_name === 'src/ledger:Ledger.refund')?.deprecated).toBe(true)
    expect(rows.find((r) => r.qualified_name === 'src/ledger:undo')?.deprecated).toBeUndefined()
    expect(lean('analyze_impact', { subject_ids: [id('src/ledger:Ledger.post')] })).toMatch(/^Ledger\.refund \S+ depth=1 calls deprecated$/m)
  })

  it('FR2344 trace_paths: the deprecated node of the path is tagged', () => {
    const input = { source_id: id('src/ledger:undo'), target_id: id('src/ledger:Ledger.post') }
    const nodes = full('trace_paths', input).data.nodes as Record<string, { deprecated?: true }>
    expect(nodes[id('src/ledger:Ledger.refund')]?.deprecated).toBe(true)
    expect(nodes[id('src/ledger:undo')]?.deprecated).toBeUndefined()
    expect(lean('trace_paths', input)).toMatch(/^Ledger\.refund \S+ deprecated$/m)
  })
})

describe('FR2342 the context map and find_symbols add the summary to a row on request, off by default in lean rows', () => {
  it('FR2342 find_symbols', () => {
    const row = (input: Record<string, unknown>) => (full('find_symbols', { text: 'reconcile', ...input }).data.symbols as Array<{ summary?: string }>)[0]!
    expect(row({}).summary).toBeUndefined()
    expect(row({ include: 'doc' }).summary).toBe('Reconciles two ledgers the way a wobbly flamingo would.')
    expect(lean('find_symbols', { text: 'reconcile' })).not.toContain('doc=')
    expect(lean('find_symbols', { text: 'reconcile', include: 'doc' })).toContain('reconcile src/ledger.ts:41 function doc="Reconciles two ledgers the way a wobbly flamingo would."')
  })

  it('FR2342 get_context_map', () => {
    const input = { focus: { symbols: ['Ledger.refund'] } }
    const post = (extra: Record<string, unknown>) => (full('get_context_map', { ...input, ...extra }).data.rows as Array<{ name: string; summary?: string }>).find((r) => r.name === 'Ledger.post')!
    expect(post({}).summary).toBeUndefined()
    expect(post({ include: 'doc' }).summary).toBe('Posts an entry to the ledger.')
    expect(lean('get_context_map', input)).not.toContain('doc=')
    expect(lean('get_context_map', { ...input, include: 'doc' })).toContain('doc="Posts an entry to the ledger."')
  })
})

describe('FR2345 SC-003 scenario 5: concept search ranks a symbol by words only its documentation holds', () => {
  it('FR2345 search_concepts for wobbly flamingo ranks reconcile first', () => {
    const r = full('search_concepts', { text: 'wobbly flamingo' }).data.symbols as Array<{ qualified_name: string; terms: string[] }>
    expect(r[0]).toMatchObject({ qualified_name: 'src/ledger:reconcile', terms: expect.arrayContaining(['wobbly', 'flamingo']) })
  })
})

describe('FR2346 scenario 6: a name a comment links to is an inferred references row from documentation, and goes stale as a doc mention does', () => {
  const recorded = () => withSnapshot(d, (db) => db.prepare(`select f.path, e.start_line as line, json_extract(a.detail, '$.text') as text, s.qualified_name as "from", t.qualified_name as "to"
    from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    join symbol s on s.id = a.source_id join symbol t on t.id = a.target_id where a.type = 'references' and a.origin = 'documentation' order by f.path, e.start_byte`).all() as Ref[])

  it('FR2346 backticks, {@link}, <see cref> and intra-doc links resolve as expected.json says', () => {
    expect(recorded()).toEqual(EXPECTED.references)
  })

  it('FR2346 get_relationships lists them as inferred references, and a documented name is no use of it for find_unused', () => {
    const rows = full('get_relationships', { subject_id: id('src/ledger:Ledger.post'), direction: 'in', types: ['references'] }).data.relationships as Array<{ origin: string; basis: string; site: { start_line: number } }>
    expect(rows.map((r) => [r.site.start_line, r.origin, r.basis])).toEqual([[10, 'documentation', 'inferred'], [25, 'documentation', 'inferred']])
    const unused = full('find_unused', { path_prefix: 'py/' }).data as { symbols?: Array<{ qualified_name: string }>; rows?: Array<{ qualified_name: string }> }
    expect(JSON.stringify(unused)).toContain('py/basket:Basket"')
  })

  it('FR2346 renaming Ledger.post makes the comments that name it stale, paired with the new name', () => {
    const file = path.join(repo, 'src/ledger.ts')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('  post(amount: number)', '  record(amount: number)').replace('this.post(-amount)', 'this.record(-amount)'))
    index()
    const stale = (tool(d, 'find_stale_mentions', {}).data.mentions as Array<{ path: string; line: number; mention: string; change: string; to: { name: string } | null }>)
      .map((m) => `${m.path}:${m.line} ${m.mention} ${m.change}${m.to ? `→${m.to.name}` : ''}`)
    expect(stale).toEqual(['src/ledger.ts:10 Ledger.post renamed→Ledger.record', 'src/ledger.ts:25 Ledger.post renamed→Ledger.record'])
  }, 120000)
})

describe('FR2348 FR2349 the attachment rules are written in languages.md, and each requirement is traced and specified', () => {
  it('FR2348 the table names the six languages, their comments and their deprecation markers', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'proofmesh', 'languages.md'), 'utf8')
    for (const word of ['## Documentation comments', '`/** */`', '`///`', 'docstring', '`@deprecated`', '`[Obsolete]`', '`#[deprecated]`', '`@Deprecated`', '`Deprecated:`', '`@deprecated(...)`']) expect(doc, word).toContain(word)
  })

  it('FR2349 FR2340 to FR2349 each have a traceability entry and a spec line', () => {
    const items = (JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')) as { items: Record<string, string[]> }).items
    const spec = fs.readFileSync(path.join(ROOT, 'specs', '001-proofmesh-foundation', 'spec.md'), 'utf8')
    for (let n = 2340; n <= 2349; n++) {
      expect(items[`FR${n}`], `FR${n}`).toContain('packages/proofmesh/test/doc-comments.test.ts')
      expect(spec).toMatch(new RegExp(`^- FR${n}: .*MUST`, 'm'))
    }
  })
})

// SC-002: measured on the pinned parity fixture (bench/parity/fixture.sh), which needs the network once; skipped where it was never built.
const PARITY = process.env.PARITY_FIXTURE ?? path.join(os.tmpdir(), 'parity-typeorm')
describe('FR2347 SC-002 documentation comments grow the parity fixture snapshot by less than 5%', () => {
  it.runIf(fs.existsSync(path.join(PARITY, 'PROVENANCE')))('FR2347 the snapshot with documentation comments is under 5% larger than the same snapshot without them', () => {
    const dir = tmpDir(), root = fs.realpathSync(tmpDir('pm-doc-parity-'))
    fs.cpSync(PARITY, root, { recursive: true })
    register(dir, root)
    index(dir, root)
    const sealed = withSnapshot(dir, (db) => db.name)
    const size = (strip: boolean) => {
      const copy = path.join(tmpDir(), 'snapshot.db')
      fs.copyFileSync(sealed, copy); fs.chmodSync(copy, 0o600)
      const db = new Database(copy)
      if (strip) db.exec(`create temp table docref as select id from assertion where type = 'references' and origin = 'documentation';
        delete from edge where assertion_id in docref; delete from assertion_evidence where assertion_id in docref; delete from assertion_candidate where assertion_id in docref; delete from assertion where id in docref;
        update symbol set detail = nullif(json_remove(detail, '$.doc', '$.deprecated'), '{}'), roles = nullif(replace(replace(replace(roles, ',"deprecated"', ''), '"deprecated",', ''), '["deprecated"]', '[]'), '[]') where detail is not null;
        delete from evidence where extractor = 'doc-comments';`)
      db.exec('vacuum'); db.close()
      return fs.statSync(copy).size
    }
    const bare = size(true)
    expect((size(false) - bare) / bare).toBeLessThan(0.05)
  }, 600000)
})
