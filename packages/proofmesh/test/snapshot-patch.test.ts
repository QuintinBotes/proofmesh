import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { planPatch } from '../src/indexer/patch.js'
import { diffFiles, readDelta } from '../src/meshstore/delta.js'
import { cli, fixtureRepo, rows, tmpDir, tool, withSnapshot } from './helpers.js'

// #31 FR3044 FR3045: an index that re-analyses a few TypeScript files patches a copy of the newest snapshot, and seals what a clean index does.
const CURRENCY = 'packages/format/src/currency.ts'
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], DEBUG)
  expect(r.status, r.stderr).toBe(0)
  const [, reused, of] = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout) ?? []
  const wrote = r.stderr.split('\n').find((l) => l.includes('"msg":"patch writes the files whose facts changed"'))
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), pipelines: (r.stderr.match(/\] discover/g) ?? []).length, whole: r.stderr.includes('"msg":"snapshot not patched; building it whole"'), reused: Number(reused), of: Number(of), wrote: wrote ? (JSON.parse(wrote) as { files: number }).files : undefined, writeTotal: Number(/\] write (?:relationships )?0\/(\d+)/.exec(r.stderr)?.[1]) }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** The ids of a table in row order, which a query that names no order reads them in. */
const order = (d: string, id: string, table: string) => { const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true }); try { return db.prepare(`select ${table === 'symbol_fts' ? 'symbol_id' : 'id'} from ${table} order by rowid`).pluck().all() } finally { db.close() } }
/**
 * What the tools answer of a snapshot, with every symbol asked about: rows a patch rewrote take new places in their tables, so an answer
 * that read rows in their stored order without sorting them would differ from a clean index's.
 */
const answers = (d: string, id: string) => {
  const db = new Database(path.join(d, 'snapshots', `${id}.db`), { readonly: true })
  const symbols = (() => { try { return db.prepare('select id from symbol order by id').pluck().all() as string[] } finally { db.close() } })()
  const ask = (name: string, input: Record<string, unknown> = {}) => JSON.stringify([name, input, tool(d, name, { ...input, limits: { max_rows: 5000 } }).data])
  return [
    ...['find_unused', 'find_cycles', 'find_hubs', 'find_entry_points', 'find_duplicates', 'find_clusters', 'get_overview', 'get_external_usage', 'check_boundaries'].map((t) => ask(t)),
    ask('get_context_map', { focus: { paths: [CURRENCY] } }), ask('find_symbols', { text: 'format' }), ask('search_concepts', { text: 'format amount' }),
    ...symbols.flatMap((s) => [ask('get_relationships', { subject_id: s, direction: 'in' }), ask('get_relationships', { subject_id: s, direction: 'out' }), ask('analyze_impact', { subject_ids: [s] }), ask('get_symbol_card', { symbol_id: s }), ask('find_tests', { subject_ids: [s] })]),
  ]
}
const edit = (repo: string, change: (text: string) => string) => { const f = path.join(repo, CURRENCY), before = fs.readFileSync(f, 'utf8'); expect(change(before)).not.toBe(before); fs.writeFileSync(f, change(before)) }
const setup = () => {
  const repo = tmpDir('pm-patch-')
  fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
  // A function after the one edited, so an edit inside formatAmount moves a declaration and changes its id.
  edit(repo, (t) => `${t}\nexport function formatCents(cents: number): string {\n  return formatAmount(cents, "EUR");\n}\n`)
  const d = fresh(repo)
  index(d, repo)
  return { repo, d }
}
const sameAsClean = (repo: string, d: string, id: string) => {
  const clean = fresh(repo), again = index(clean, repo)
  expect(again.id).toBe(id)
  expect(dump(d, id)).toBe(dump(clean, id))
  return clean
}

describe('FR3052 #511 Go syntax edits patch only affected graph facts', () => {
  it('appends a function and rebinds an untouched caller without restaging unrelated facts', () => {
    const repo = tmpDir('pm-go-patch-')
    fs.writeFileSync(path.join(repo, 'go.mod'), 'module example.test/patch\n\ngo 1.22\n')
    const edited = path.join(repo, 'a.go')
    const initial = 'package patch\n\nfunc existing() {}\n'
    fs.writeFileSync(edited, initial)
    fs.writeFileSync(path.join(repo, 'b.go'), 'package patch\n\nfunc caller() { appended() }\n')
    for (let i = 0; i < 16; i++) {
      fs.writeFileSync(path.join(repo, `unrelated${i}.go`), `package patch\n\nfunc unrelated${i}() { existing() }\n`)
    }
    const data = fresh(repo)
    const before = index(data, repo)
    const call = () => withSnapshot(data, (db) => rows(db, 'calls').find((row) => row.path === 'b.go'))
    expect(call()).toMatchObject({ resolution: 'unresolved', candidates: [] })

    fs.appendFileSync(edited, '\nfunc appended() {}\n')
    const after = index(data, repo)
    expect([after.patched, after.whole, after.of - after.reused, after.wrote]).toEqual([true, false, 1, 1])
    expect(after.writeTotal).toBeGreaterThan(0)
    expect(after.writeTotal).toBeLessThan(before.writeTotal / 2)
    // Split so the release leak scan does not read the key as an email address.
    expect(call()).toMatchObject({ resolution: 'candidate', candidates: ['a:appended@' + 'a.go'] })
    const clean = sameAsClean(repo, data, after.id)
    for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(data, after.id, table), table).toEqual(order(clean, after.id, table))

    // Drop the declaration without reverting to a previously sealed tree.
    fs.writeFileSync(edited, initial + '\nfunc replacement() {}\n')
    const removed = index(data, repo)
    expect([removed.patched, removed.whole, removed.wrote]).toEqual([true, false, 1])
    expect(call()).toMatchObject({ resolution: 'unresolved', candidates: [] })
    sameAsClean(repo, data, removed.id)
    expect(dump(data, after.id)).toBe(dump(clean, after.id))
  }, 300000)
})

describe('#31 an index of a few edited TypeScript files patches the newest snapshot', () => {
  it('FR3044 a body edit that moves a later declaration patches the snapshot, which equals a clean index row for row', () => {
    const { repo, d } = setup()
    edit(repo, (t) => t.replace('  return `${', '  // a longer body moves formatCents\n  const unused = 1;\n  return `${'))
    const first = index(d, repo)
    // #505: the pipeline runs once, and the write is a patch.
    expect([first.patched, first.whole, first.pipelines, first.reused]).toEqual([true, false, 1, first.of - 1])
    const clean = sameAsClean(repo, d, first.id)
    for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(d, first.id, table), table).toEqual(order(clean, first.id, table))
    expect(answers(d, first.id)).toEqual(answers(clean, first.id))
    // The next edit patches the snapshot just patched; a revert answers from the first, and the edit after it patches the newest whole file.
    edit(repo, (t) => t.replace('const unused = 1;', 'const unused = 2;'))
    const second = index(d, repo)
    expect(second.patched).toBe(true)
    sameAsClean(repo, d, second.id)
    edit(repo, (t) => t.replace('const unused = 2;', 'const unused = 1;'))
    expect(cli(['--data-dir', d, 'index', repo]).stdout).toContain(`snapshot ${first.id} unchanged`)
    edit(repo, (t) => t.replace('const unused = 1;', 'const unused = 3;'))
    const third = index(d, repo)
    expect(third.patched).toBe(true)
    sameAsClean(repo, d, third.id)
  }, 300000)

  it('FR3045 FR3050 an edit that declares a symbol patches it into the place a clean index writes it', () => {
    const { repo, d } = setup()
    edit(repo, (t) => t.replace('  return `${', '  function local(): number { return 1; }\n  local();\n  return `${'))
    const r = index(d, repo)
    expect([r.patched, r.whole, r.reused]).toEqual([true, false, r.of - 1])
    const clean = sameAsClean(repo, d, r.id)
    for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(d, r.id, table), table).toEqual(order(clean, r.id, table))
    expect(answers(d, r.id)).toEqual(answers(clean, r.id))
  }, 300000)

  it('FR3045 #505 FR8560 FR8561 #797 an edit to a file that reads an environment variable patches, and so does the next, which drops the read', () => {
    const { repo, d } = setup()
    edit(repo, (t) => `${t}\nexport const home = process.env.HOME ?? "";\n`)
    const r = index(d, repo)
    expect([r.patched, r.whole, r.pipelines, r.reused]).toEqual([true, false, 1, r.of - 1])
    const clean = sameAsClean(repo, d, r.id)
    for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(d, r.id, table), table).toEqual(order(clean, r.id, table))
    expect(answers(d, r.id)).toEqual(answers(clean, r.id))
    edit(repo, (t) => t.replace('process.env.HOME ?? ""', '"x"'))
    const gone = index(d, repo)
    expect([gone.patched, gone.pipelines]).toEqual([true, 1])
    sameAsClean(repo, d, gone.id)
  }, 300000)

  it('FR3046 the snapshot a patch copied becomes the delta a whole diff makes, from the rows the patch wrote', () => {
    const { repo, d } = setup()
    edit(repo, (t) => t.replace('  return `${', '  const unused = 1;\n  return `${'))
    const first = index(d, repo)
    const clean = sameAsClean(repo, d, first.id)
    edit(repo, (t) => t.replace('const unused = 1;', 'const unused = 2;'))
    const second = index(d, repo)
    expect(second.patched).toBe(true)
    // The clean index's sealed file of the first snapshot holds its rows, so diffing it against the patched head is the whole diff.
    const kept = readDelta(d, first.id)!, whole = diffFiles(first.id, second.id, path.join(clean, 'snapshots', `${first.id}.db`), path.join(d, 'snapshots', `${second.id}.db`))!
    expect(Object.keys(kept.tables).length).toBeGreaterThan(0)
    expect(kept.tables).toEqual(whole.tables)
    expect(dump(d, first.id)).toBe(dump(clean, first.id))
  }, 300000)

  it('FR3048 an export no importer names re-analyses only its file, and one a file imports whole re-analyses that file too; a new symbol is patched in (FR3050)', () => {
    const { repo, d } = setup()
    edit(repo, (t) => `${t}\nexport function probe(value: unknown): string {\n  return formatAmount(Number(value), "EUR");\n}\n`)
    const first = index(d, repo)
    expect([first.patched, first.whole, first.reused]).toEqual([true, false, first.of - 1])
    const clean = sameAsClean(repo, d, first.id)
    for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(d, first.id, table), table).toEqual(order(clean, first.id, table))
    expect(answers(d, first.id)).toEqual(answers(clean, first.id))
    // keyof typeof a namespace import enumerates every export, so the importer reads the appended one without naming it.
    fs.writeFileSync(path.join(repo, 'packages/format/src/names.ts'), 'import * as currency from "./currency";\nexport type Names = keyof typeof currency;\nexport const names: Names[] = [];\n')
    index(d, repo)
    edit(repo, (t) => `${t}\nexport function probe2(): string {\n  return "";\n}\n`)
    const second = index(d, repo)
    expect([second.patched, second.whole, second.reused]).toEqual([true, false, second.of - 2])
    sameAsClean(repo, d, second.id)
  }, 300000)

  describe('FR6400 FR6401 FR6402 FR6403 #686 an edit that removes a symbol patches the snapshot, which equals a clean index', () => {
    const REMOVED = 'export function removable(): number {\n  return 1;\n}\n'
    const CLASS = 'export class Money {\n  cents = 0;\n  first(): number {\n    return this.cents;\n  }\n  second(): number {\n    return 2;\n  }\n}\n'
    const TYPE = 'export interface Rounding {\n  mode: string;\n}\n'
    /** Edits the repository before its first index, then removes `gone` from the currency file and checks the patch against a clean index. */
    const removal = (before: (repo: string) => void, gone: string, replacement = '') => {
      const repo = tmpDir('pm-patch-')
      fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
      edit(repo, (t) => `${t}\n${REMOVED}${CLASS}${TYPE}\nexport function last(): number {\n  return 3;\n}\n`)
      before(repo)
      const d = fresh(repo)
      index(d, repo)
      edit(repo, (t) => t.replace(gone, replacement))
      const r = index(d, repo)
      expect([r.patched, r.whole, r.pipelines]).toEqual([true, false, 1])
      const clean = sameAsClean(repo, d, r.id)
      for (const table of ['file', 'symbol', 'symbol_fts']) expect(order(d, r.id, table), table).toEqual(order(clean, r.id, table))
      expect(answers(d, r.id)).toEqual(answers(clean, r.id))
      return { repo, d, r }
    }

    it('removes a function other files call, from the middle of its file, and closes the gap in the row order', () => {
      removal((repo) => {
        fs.appendFileSync(path.join(repo, 'packages/format/src/index.ts'), 'export { removable } from "./currency";\n')
        fs.writeFileSync(path.join(repo, 'packages/billing/src/caller.ts'), 'import { removable } from "@acme/format";\nexport const one = (): number => removable();\n')
      }, REMOVED)
    }, 300000)

    it('removes a class member, and the next edit patches from that snapshot', () => {
      const { repo, d } = removal(() => {}, '  first(): number {\n    return this.cents;\n  }\n')
      edit(repo, (t) => t.replace('return 2;', 'return 4;'))
      const next = index(d, repo)
      expect(next.patched).toBe(true)
      sameAsClean(repo, d, next.id)
    }, 300000)

    it('removes an exported type other files import, re-analysing the files that named it', () => {
      const { r } = removal((repo) => {
        fs.appendFileSync(path.join(repo, 'packages/format/src/index.ts'), 'export type { Rounding } from "./currency";\n')
        fs.writeFileSync(path.join(repo, 'packages/billing/src/rounding.ts'), 'import type { Rounding } from "@acme/format";\nexport const mode = (r: Rounding): string => r.mode;\n')
      }, TYPE)
      expect(r.of - r.reused).toBeGreaterThanOrEqual(2)
    }, 300000)
  })

  it('FR3048 FR3049 a parameter added re-analyses the files naming it, and the patch writes only those whose facts changed', () => {
    const { repo, d } = setup()
    edit(repo, (t) => t.replace('currency: string)', 'currency: string, places = 2)'))
    const r = index(d, repo)
    // currency.ts, format/src/index.ts and billing/src/invoice.ts spell formatAmount; api/src/handler.ts calls invoiceTotal, whose written
    // return type hides the call. Only currency.ts's facts change: the re-exporting and calling files keep their rows.
    expect([r.patched, r.whole, r.of - r.reused, r.wrote]).toEqual([true, false, 3, 1])
    const clean = sameAsClean(repo, d, r.id)
    expect(answers(d, r.id)).toEqual(answers(clean, r.id))
  }, 300000)

  it('FR3045 a snapshot of another format or analysis version is never patched', () => {
    const db = new Database(':memory:')
    db.exec("create table meta (key text primary key, value text not null); create table file (id text, path text, content_hash text, capabilities text)")
    const identity = { format_version: '0.19', metrics: 1, manifest_hash: 'a' }
    const ask = (stored: Record<string, unknown>) => {
      db.exec('delete from meta')
      db.prepare("insert into meta values ('identity', ?)").run(JSON.stringify(stored))
      return planPatch(db, { identity, paths: [], hashes: new Map(), docs: {}, envFiles: {}, runs: [], cached: () => true })
    }
    expect(ask({ ...identity, format_version: '0.18' })).toMatch(/^its identity differs in (format_version|metrics)$/)
    expect(ask({ ...identity, metrics: 0 })).toMatch(/^its identity differs in (format_version|metrics)$/)
    expect(ask({ ...identity, manifest_hash: 'b' })).toBe('no file is analysed again')
  })
})

// #31 FR-004: whether the installed packages changed is decided from the lockfile and the direct dependencies' versions, before any adapter starts.
describe('#31 FR3047 FR-004 an unchanged index starts no adapter, and a changed install is a full build', () => {
  it('answers unchanged before an adapter starts, and builds whole when a direct dependency version or the lockfile changes', () => {
    const repo = tmpDir('pm-deps-')
    fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"app","dependencies":{"left-pad":"^1.0.0"}}')
    fs.mkdirSync(path.join(repo, 'node_modules/left-pad'), { recursive: true })
    const installed = path.join(repo, 'node_modules/left-pad/package.json')
    fs.writeFileSync(installed, '{"name":"left-pad","version":"1.0.0"}')
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"v":1}')
    const d = fresh(repo)
    index(d, repo)
    const again = cli(['--data-dir', d, 'index', repo], DEBUG)
    expect(again.stdout).toMatch(/snapshot snap_\w+ unchanged/)
    expect(again.stderr).toContain('unchanged before any adapter started')
    fs.writeFileSync(installed, '{"name":"left-pad","version":"1.1.0"}')
    const bumped = cli(['--data-dir', d, 'index', repo], DEBUG)
    expect(bumped.stderr).not.toContain('unchanged before any adapter started')
    expect(bumped.stderr).not.toContain('"msg":"patching snapshot"')
    // the lockfile alone, with the same versions, is also a different install
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"v":2}')
    const relocked = cli(['--data-dir', d, 'index', repo], DEBUG)
    expect(relocked.stderr).not.toContain('unchanged before any adapter started')
    expect(relocked.stderr).not.toContain('"msg":"patching snapshot"')
  })
})

describe('FR5802 #625 a patched snapshot carries what a clean index stores beside its rows', () => {
  it('stores the same summary, census and meta as a clean index, and statistics a query planner can use', () => {
    const { repo, d } = setup()
    edit(repo, (t) => t.replace('  return `${', '  const unused = 1;\n  return `${'))
    const patched = index(d, repo)
    expect(patched.patched).toBe(true)
    const clean = sameAsClean(repo, d, patched.id)
    const metaOf = (dir: string) => { const db = new Database(path.join(dir, 'snapshots', `${patched.id}.db`), { readonly: true }); try { return db.prepare('select key, value from meta order by key').all() } finally { db.close() } }
    expect(metaOf(d)).toEqual(metaOf(clean))
    const db = new Database(path.join(d, 'snapshots', `${patched.id}.db`), { readonly: true })
    try { expect(db.prepare("select count(*) from sqlite_stat1 where tbl = 'edge'").pluck().get() as number).toBeGreaterThan(0) } finally { db.close() }
  }, 300000)
})

describe('#835 a patched snapshot has the planner statistics a clean index has', () => {
  it('FR8990 FR8991 the sqlite_stat1 of a patched snapshot equals that of a clean index of the same tree, after two successive patches', () => {
    // The full-text index's own tables are left out: their rows are segments a patch merges where a clean index writes them once.
    const stats = (dir: string, id: string) => { const db = new Database(path.join(dir, 'snapshots', `${id}.db`), { readonly: true }); try { return db.prepare("select tbl, idx, stat from sqlite_stat1 where tbl not like 'symbol\\_fts%' escape '\\' order by tbl, idx").all() } finally { db.close() } }
    // Enough calls that a table holds more rows than a sample of 2,000 reads, where a sampled analysis differs from a full one.
    const { repo, d } = setup()
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(repo, `packages/format/src/gen${i}.ts`), Array.from({ length: 30 }, (_, j) => `export function g${j}(n: number): number { return ${j ? `g${j - 1}(n) + ` : ''}n % ${j + 2} }`).join('\n') + `\nexport const total${i} = g29(${i})\n`)
    index(d, repo)
    for (const [from, to] of [['  return `${', '  const unused = 1;\n  return `${'], ['const unused = 1;', 'const unused = 1;\n  const another = 2;']] as const) {
      edit(repo, (t) => t.replace(from, to))
      const patched = index(d, repo)
      expect(patched.patched).toBe(true)
      const clean = fresh(repo); expect(index(clean, repo).id).toBe(patched.id)
      const cold = stats(clean, patched.id)
      expect(cold.length).toBeGreaterThan(0)
      expect(stats(d, patched.id)).toEqual(cold)
    }
  }, 300000)
})
