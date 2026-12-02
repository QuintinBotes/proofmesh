import { beforeAll, describe, expect, it } from 'vitest'
import { assertionKey, keyCols, nodeKey, primeAssertionKeys } from '../src/meshstore/order.js'
import { fixtureRepo, indexedDataDir, symbolId, tool, withSnapshot } from './helpers.js'

let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('tests-reach'))) })

/** Runs fn with every db.prepare counted, returning the count. */
const prepares = (db: { prepare: (...a: any[]) => unknown }, fn: () => void): number => {
  const real = db.prepare.bind(db); let n = 0
  db.prepare = (...a: any[]) => { n++; return real(...a) }
  try { fn() } finally { db.prepare = real as typeof db.prepare }
  return n
}

describe('FR8290 FR8291 FR8292 FR8293 ordering keys of a hub walk cost one lookup, not one statement per row (#777)', () => {
  it('FR8290 the key of every node and assertion in a snapshot is read through statements prepared at most once each', () => {
    withSnapshot(d, (db) => {
      const ids = (db.prepare('select id from symbol').pluck().all() as string[]), as = (db.prepare('select id from assertion').pluck().all() as string[])
      expect(ids.length).toBeGreaterThan(5)
      nodeKey(db, ids[0]!); assertionKey(db, as[0]!)
      expect(prepares(db, () => { for (const id of ids) nodeKey(db, id); for (const id of as) assertionKey(db, id) })).toBe(0)
    })
  })

  it('FR8291 an edge row carrying its assertion\'s site primes the key, which equals the one looked up and costs no query', () => {
    withSnapshot(d, (db) => {
      const rows = db.prepare(`select e.assertion_id${keyCols(db)} from edge e join assertion a on a.id = e.assertion_id`).all() as Array<{ assertion_id: string }>
      expect(rows.length).toBeGreaterThan(0)
      nodeKey(db, db.prepare('select id from symbol').pluck().get() as string)
      expect(prepares(db, () => { primeAssertionKeys(db, rows); for (const r of rows) assertionKey(db, r.assertion_id) })).toBe(0)
      const primed = rows.map((r) => assertionKey(db, r.assertion_id))
      const plain = withSnapshot(d, (other) => rows.map((r) => assertionKey(other, r.assertion_id)))
      expect(primed).toEqual(plain)
    })
  })

  it('FR8292 analyze_impact and find_tests list the same dependents and tests, in the same order, as before', () => {
    const id = symbolId(d, 'src/core:core')
    expect((tool(d, 'analyze_impact', { subject_ids: [id] }).data as any).dependents.map((x: any) => [x.qualified_name, x.depth])).toEqual([['src/service:service', 1], ['test/service.test:serviceAddsOne', 2]])
    expect((tool(d, 'find_tests', { subject_ids: [id] }).data as any).tests.map((t: any) => [t.qualified_name, t.depth])).toEqual([['test/service.test:serviceAddsOne', 2]])
  })
})
