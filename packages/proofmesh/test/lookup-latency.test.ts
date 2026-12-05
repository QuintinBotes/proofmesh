import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { generatedPaths } from '../src/query/generated-policy.js'
import { perSnapshot } from '../src/query/per-snapshot.js'
import { runTool } from '../src/query/tools.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

// #705: a single-subject lookup on a large repository. The expectations are hand-written from the repository below: 40 files each calling `o.run()`
// on an untyped receiver (an unresolved site that calls the name `run`) and twenty other names, beside a declaration of `run` and one nothing calls.
const FILES: Record<string, string> = {
  'core/widget.ts': 'export class Widget {\n  run(n: number): number { return n }\n  idle(): number { return 0 }\n}\nexport function get_user(): number { return 1 }\nexport function getXuser(): number { return 2 }\nexport function ab(): number { return 3 }\n',
}
for (let i = 0; i < 40; i++) {
  FILES[`callers/c${i}.ts`] = `export function f${i}(o: any): void {\n  o.run(${i})\n${Array.from({ length: 20 }, (_, j) => `  o.m${i}_${j}()`).join('\n')}\n}\n`
}

let dataDir: string, snapshotId: string
beforeAll(async () => { ({ dataDir, snapshotId } = await indexedRepo(FILES)) }, 240000)

const lean = (name: string, file: string, direction = 'in') => runTool(dataDir, 'get_relationships', { subject_id: { name, path: file }, direction, envelope: 'compact' })

describe('FR7400 FR7401 the sealed snapshot indexes its unresolved call sites, and an inbound lookup reads them through the indexes', () => {
  it('FR7400 the format is 0.20 or later and the snapshot holds partial indexes over the unresolved calls, the deprecated symbols and the generated files', () => {
    expect(FORMAT_VERSION).toBe('0.22')
    const sql = withSnapshot(dataDir, (db) => Object.fromEntries((db.prepare("select name, sql from sqlite_master where type = 'index' and name in ('assertion_unresolved_by_callee', 'assertion_unresolved_by_site', 'symbol_deprecated', 'file_generated')").all() as Array<{ name: string; sql: string }>).map((r) => [r.name, r.sql])))
    expect(Object.keys(sql).sort()).toEqual(['assertion_unresolved_by_callee', 'assertion_unresolved_by_site', 'file_generated', 'symbol_deprecated'])
    expect(sql.assertion_unresolved_by_callee).toContain("WHERE type = 'calls' AND resolution = 'unresolved'")
  })

  it('FR7400 the deprecated symbols and the generated files are read from their indexes, not from every symbol and file', () => {
    const plans = withSnapshot(dataDir, (db) => [
      `select id from symbol where roles like '%"deprecated"%'`,
      "select f.path from file f where json_extract(f.capabilities, '$.generated') = 'true'",
    ].map((q) => (db.prepare(`explain query plan ${q}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ')))
    expect(plans[0]).toContain('USING INDEX symbol_deprecated')
    expect(plans[1]).toContain('USING INDEX file_generated')
  })

  it('FR7401 the sites that call a name are found through the callee index, not by reading every call site', () => {
    const plan = withSnapshot(dataDir, (db) => (db.prepare("explain query plan select count(*) as n from assertion a where a.type = 'calls' and a.resolution = 'unresolved' and json_extract(a.detail, '$.callee') = ?").all('run') as Array<{ detail: string }>).map((r) => r.detail).join(' | '))
    expect(plan).toContain('USING INDEX assertion_unresolved_by_callee')
  })

  it('FR7401 the answer lists the sites that call the name first and counts them, and a name nothing calls counts none', () => {
    const named = lean('run', 'core/widget.ts').data as { totals: { boundaries_calling_name: number }; boundaries: Array<{ calls_name?: boolean; path: string }> }
    expect(named.totals.boundaries_calling_name).toBe(40)
    expect(named.boundaries.slice(0, 10).every((b) => b.calls_name === true)).toBe(true)
    expect(named.boundaries.map((b) => b.path).slice(0, 3)).toEqual(['callers/c0.ts', 'callers/c1.ts', 'callers/c10.ts'])
    const none = lean('idle', 'core/widget.ts').data as { totals: { boundaries_calling_name: number }; boundaries: Array<{ calls_name?: boolean; path: string }> }
    expect(none.totals.boundaries_calling_name).toBe(0)
    // The nearest others by path come after, ten of them, from the unresolved sites in site order.
    expect(none.boundaries).toHaveLength(10)
    expect(none.boundaries.every((b) => b.calls_name === undefined)).toBe(true)
    expect(none.boundaries.map((b) => b.path)).toEqual(Array(10).fill('callers/c0.ts'))
  })
})

describe('FR7402 find_symbols narrows a name of three or more characters in the trigram index and still judges it by the LIKE test', () => {
  const names = (text: string) => (tool(dataDir, 'find_symbols', { text }).data as { symbols: Array<{ name: string }> }).symbols.map((s) => s.name).sort()
  it('FR7402 an underscore is a character, not a wildcard, and case is ignored', () => {
    expect(names('get_user')).toEqual(['get_user'])
    expect(names('GET_USER')).toEqual(['get_user'])
    expect(names('getXuser')).toEqual(['getXuser'])
    expect(names('t_u')).toEqual(['get_user'])
  })
  it('FR7402 a name of one or two characters and a name nothing has are answered', () => {
    expect(names('ab')).toContain('ab')
    expect(names('zzzNoSuchName')).toEqual([])
    expect(names('"quoted')).toEqual([])
  })
})

describe('FR7403 values derived from a whole snapshot are worked out once per process', () => {
  it('FR7403 a second open of the same sealed file reuses the value, and a file that changed does not', () => {
    let computed = 0
    const value = () => withSnapshot(dataDir, (db) => perSnapshot(db, 'probe', () => ++computed))
    expect([value(), value(), value()]).toEqual([1, 1, 1])
    // A copy is another file: its own path, so its own value.
    const copy = path.join(dataDir, 'copy.db')
    fs.copyFileSync(path.join(dataDir, 'snapshots', `${snapshotId}.db`), copy)
    const db = new Database(copy, { readonly: true })
    try { expect(perSnapshot(db, 'probe', () => ++computed)).toBe(2) } finally { db.close() }
    // A database with no file is never cached.
    const memory = new Database(':memory:')
    try { expect([perSnapshot(memory, 'probe', () => ++computed), perSnapshot(memory, 'probe', () => ++computed)]).toEqual([3, 4]) } finally { memory.close() }
  })
  it('FR7403 the generated-file set and the deprecated symbols are the same on every call', () => {
    expect(withSnapshot(dataDir, (db) => generatedPaths(db))).toBe(withSnapshot(dataDir, (db) => generatedPaths(db)))
  })
})

describe('FR7404 a sealed file checked once is not hashed again while it is the same file', () => {
  it('FR7404 the seal records the digest and file it checked beside the cache', () => {
    const marker = path.join(dataDir, 'cache', 'verified', snapshotId)
    const [digest, stamp] = fs.readFileSync(marker, 'utf8').split('\n')
    const file = path.join(dataDir, 'snapshots', `${snapshotId}.db`), st = fs.statSync(file)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(stamp).toBe(`${st.size}:${st.mtimeMs}:${st.ino}`)
  })
})

describe('FR7406 the compatibility table names the snapshot format that carries the indexes', () => {
  it('FR7406 COMPATIBILITY.md says format 0.22, and which sealed snapshots hold the indexes', () => {
    const table = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'COMPATIBILITY.md'), 'utf8')
    expect(table).toMatch(/\| Snapshot file format \| 0\.22 \|/)
    expect(table).toMatch(/0\.20.*assertion_unresolved_by_callee/s)
  })
})
