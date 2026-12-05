import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { writeBatch } from '../src/indexer/coordinator.js'
import type { AnalyzeResponse } from '../src/core/generated.js'

type Sym = AnalyzeResponse['symbols'][number]
type Result = AnalyzeResponse['file_results'][number]
const producer = { id: 'fake', version: '1', mode: 'no_execution' as const }
const sym = (path: string, name: string) => ({ path, name }) as unknown as Sym
const result = (path: string) => ({ path, status: 'ok', capabilities: {} }) as unknown as Result
const response = (symbols: Sym[], files: string[]) => ({ symbols, relationships: [], file_results: files.map(result), diagnostics: [] }) as unknown as AnalyzeResponse
const busy = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* a slow write */ } }

/** A writer that records each call, writes a row for it and takes `ms` per call. */
function writer(db: Database.Database, ms = 0) {
  const calls: string[] = []
  const row = db.prepare('insert into t (v) values (?)')
  return {
    calls,
    symbols: (s: Sym[]) => { calls.push(`symbols ${s.map((x) => `${x.path}:${x.name}`).join(',')}`); row.run('s'); busy(ms) },
    positionFacts: (f: Result[]) => { calls.push(`positions ${f.map((x) => x.path).join(',')}`); row.run('p'); busy(ms) },
  }
}
const open = () => { const db = new Database(':memory:'); db.exec('create table t (v text); create table done (b integer)'); return db }

describe('FR11010 to FR11013: a batch is written a file at a time in one transaction, letting the event loop run (#624)', () => {
  it('FR11010: every symbol of a file goes to the writer together, files in order, then each file\'s position facts, and the batch is marked done in the same transaction', async () => {
    const db = open(), w = writer(db)
    let inTransaction: boolean | undefined
    await writeBatch(db, w, response([sym('a.ts', 'x'), sym('a.ts', 'y'), sym('b.ts', 'z')], ['a.ts', 'b.ts']), producer, () => { inTransaction = db.inTransaction; db.exec('insert into done values (0)') })
    expect(w.calls).toEqual(['symbols a.ts:x,a.ts:y', 'symbols b.ts:z', 'positions a.ts', 'positions b.ts'])
    expect(inTransaction).toBe(true)
    expect(db.inTransaction).toBe(false)
    expect(db.prepare('select count(*) from t').pluck().get()).toBe(4)
  })

  it('FR11010: a batch whose symbols are not in runs by file is given to the writer in one call, as before', async () => {
    const db = open(), w = writer(db)
    await writeBatch(db, w, response([sym('a.ts', 'x'), sym('b.ts', 'y'), sym('a.ts', 'z')], ['a.ts', 'b.ts']), producer, () => {})
    expect(w.calls[0]).toBe('symbols a.ts:x,b.ts:y,a.ts:z')
    expect(w.calls).toHaveLength(3)
  })

  it('FR11011: while a slow batch is written, a reply that arrives is handled before the batch ends, not after it', async () => {
    const db = open(), w = writer(db, 3)
    const files = Array.from({ length: 20 }, (_, i) => `f${i}.ts`)
    let handledAt = -1
    setImmediate(() => { handledAt = w.calls.length })
    await writeBatch(db, w, response(files.map((f) => sym(f, 'x')), files), producer, () => {})
    expect(handledAt).toBeGreaterThan(0)
    expect(handledAt).toBeLessThan(w.calls.length)
  })

  it('FR11012: a write that fails rolls the whole batch back and is not marked done', async () => {
    const db = open(), w = writer(db)
    const failing = { ...w, positionFacts: (f: Result[]) => { if (f[0]!.path === 'b.ts') throw new Error('boom'); w.positionFacts(f) } }
    await expect(writeBatch(db, failing, response([sym('a.ts', 'x'), sym('b.ts', 'y')], ['a.ts', 'b.ts']), producer, () => db.exec('insert into done values (0)'))).rejects.toThrow('boom')
    expect(db.inTransaction).toBe(false)
    expect(db.prepare('select count(*) from t').pluck().get()).toBe(0)
    expect(db.prepare('select count(*) from done').pluck().get()).toBe(0)
  })
})
