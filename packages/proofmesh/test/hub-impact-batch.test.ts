import { beforeAll, describe, expect, it } from 'vitest'
import { analyzeImpact, IMPACT_TYPES, upEdges } from '../src/query/impact.js'
import { nodeKey, primeNodeKeys } from '../src/meshstore/order.js'
import { fixtureRepo, indexedDataDir, symbolId, tool, withSnapshot } from './helpers.js'

let d: string, dispatch: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('tests-reach'))); ({ dataDir: dispatch } = await indexedDataDir(fixtureRepo('rename-parity'))) })

/** The SQL of every statement run while fn does. */
const ran = (db: { prepare: (...a: any[]) => any }, fn: () => void): string[] => {
  const real = db.prepare.bind(db), sqls: string[] = []
  db.prepare = (sql: string) => {
    const st = real(sql)
    return new Proxy(st, { get: (t, k) => typeof t[k] === 'function' && ['get', 'all', 'run'].includes(k as string) ? (...a: any[]) => { sqls.push(sql); return t[k](...a) } : typeof t[k] === 'function' ? t[k].bind(t) : t[k] })
  }
  try { fn() } finally { db.prepare = real as typeof db.prepare }
  return sqls
}

describe('FR8480 FR8481 FR8482 FR8483 FR8484 a hub walk reads its per-node lookups a level at a time (#777)', () => {
  it('FR8480 primed node keys equal the looked-up ones for a symbol, a file, an external symbol and an unknown id', () => {
    withSnapshot(d, (db) => {
      const ids = [...(db.prepare('select id from symbol').pluck().all() as string[]), ...(db.prepare('select id from file').pluck().all() as string[]), ...(db.prepare('select id from external_symbol').pluck().all() as string[]), 'sym_nowhere']
      expect(ids.length).toBeGreaterThan(8)
      const looked = withSnapshot(d, (other) => ids.map((id) => nodeKey(other, id)))
      primeNodeKeys(db, ids)
      const known = ids.slice(0, -1)
      expect(ran(db, () => expect(known.map((id) => nodeKey(db, id))).toEqual(looked.slice(0, -1)))).toEqual([])
      expect(nodeKey(db, 'sym_nowhere')).toBe(looked[ids.length - 1])
    })
  })

  it('FR8481 a walk looks up no symbol key and no dispatch edge one node at a time, and a chunk of sources is searched by source and type', () => {
    withSnapshot(d, (db) => {
      const id = symbolId(d, 'src/core:core')
      const sqls = ran(db, () => { analyzeImpact(db, 'hub-impact-batch', [id], IMPACT_TYPES, 10, 100) })
      expect(sqls.length).toBeGreaterThan(0)
      expect(sqls.filter((s) => /s\.id = \?/.test(s) || /e\.src = \?/.test(s))).toEqual([])
    })
  })

  it('FR8481 one batched read of dispatch edges gives each source the edges its own lookup gives, in the same order', () => {
    withSnapshot(dispatch, (db) => {
      const ids = db.prepare('select id from symbol').pluck().all() as string[]
      const one = db.prepare("select e.dst, e.src from edge e join assertion a on a.id = e.assertion_id where e.src = ? and e.type in ('implements', 'overrides') and e.resolution = 'resolved'")
      const batched = upEdges(db, ids, ['implements', 'overrides'])
      expect(batched.length).toBeGreaterThan(0)
      for (const id of ids) expect(batched.filter((r) => r.src === id).map((r) => r.dst)).toEqual((one.all(id) as Array<{ dst: string }>).map((r) => r.dst))
    })
  })

  it('FR8482 FR8483 analyze_impact and find_tests list the same dependents and tests, in the same order, as before', () => {
    const id = symbolId(d, 'src/core:core')
    expect((tool(d, 'analyze_impact', { subject_ids: [id] }).data as any).dependents.map((x: any) => [x.qualified_name, x.depth])).toEqual([['src/service:service', 1], ['test/service.test:serviceAddsOne', 2]])
    expect((tool(d, 'find_tests', { subject_ids: [id] }).data as any).tests.map((t: any) => [t.qualified_name, t.depth])).toEqual([['test/service.test:serviceAddsOne', 2]])
  })
})
