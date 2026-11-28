import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, rows, symbolId, tool, withSnapshot } from './helpers.js'

const source = `// Préface
function leaf() { return 1 }
export class Base {
  constructor() {
    const read = () => new.target
    void new.target; if (false) new (new.target)()
  }
  run(n: number): number {
    function visit(n: number): number
    function visit(n: number): number {
      function next() { return leaf() }
      return n ? (visit)(n - 1) : next()
    }
    if (n < 0) { function visit() { return leaf() }; return visit() }
    return visit(n)
  }
}
export class Derived extends Base { constructor() { super() } }
export function ordinary() { return new.target }
export const other = () => { function visit() { return leaf() }; return visit() }
export function dispatch(cb: () => number) {
  function inner() { return cb() }
  return inner()
}
`

describe('TypeScript lexical declarations and uses', () => {
  let dataDir: string, repo: string
  beforeAll(async () => { ({ dataDir, repo } = await indexedRepo({ 'a.ts': source, 'tsconfig.json': '{"include":["a.ts"]}' })) })

  it('FR3012 attributes incoming, outgoing and recursive calls to scoped local functions at their own sites', () => {
    withSnapshot(dataDir, db => {
      const calls = rows(db, 'calls').filter(r => r.to?.startsWith('a:')).map(r => [r.from, r.to, r.line])
      expect(calls).toEqual(expect.arrayContaining([
        ['a:Base.run', 'a:Base.run.visit', 15], ['a:Base.run.visit', 'a:Base.run.visit', 12],
        ['a:Base.run.visit', 'a:Base.run.visit.next', 12], ['a:Base.run.visit.next', 'a:leaf', 11],
        ['a:Base.run', 'a:Base.run.visit~2', 14], ['a:Base.run.visit~2', 'a:leaf', 14],
        ['a:other', 'a:other.visit', 20], ['a:other.visit', 'a:leaf', 20],
      ]))
      const captured = rows(db, 'calls').filter(r => r.from === 'a:dispatch.inner')
      expect(captured).toHaveLength(1)
      expect(captured[0]).toMatchObject({ to: null, resolution: 'unresolved', line: 22 })
      expect(db.prepare("select start_line from symbol where qualified_name='a:Base.run.visit'").all()).toEqual([{ start_line: 10 }])
    })
    const located = tool(dataDir, 'get_symbols_at', { locations: ['a.ts:11', 'a.ts:12', 'a.ts:15'], envelope: 'full' })
    const positions = located.data.results as { symbol: { qualified_name: string } }[]
    expect(positions.map(p => p.symbol.qualified_name)).toEqual(['a:Base.run.visit.next', 'a:Base.run.visit', 'a:Base.run'])
  })

  it('FR3013 cites each lexical new.target on its class, including arrows and derived construction', () => {
    withSnapshot(dataDir, db => {
      expect(rows(db, 'calls').filter(r => r.from === 'a:Base.constructor')).toMatchObject([{ line: 6, resolution: 'unresolved', to: null }])
      expect(rows(db, 'calls').filter(r => r.from === 'a:Derived.constructor').map(r => r.to)).toEqual(['a:Base.constructor'])
    })
    const result = tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'a:Base.constructor'), direction: 'out', types: ['references'], envelope: 'full' })
    const links = result.data.relationships as { other: { qualified_name: string }; detail: { use: string }; evidence_ids: string[] }[]
    expect(links).toMatchObject([{ other: { qualified_name: 'a:Base' }, detail: { use: 'new_target' } }])
    const evidence = tool(dataDir, 'read_evidence', { evidence_ids: links[0]!.evidence_ids, envelope: 'full' })
    const excerpts = evidence.data.evidence as { start_byte: number; end_byte: number; text: string }[]
    const offsets = [...source.matchAll(/new\.target/g)].slice(0, 3).map(m => Buffer.byteLength(source.slice(0, m.index)))
    expect(excerpts.map(e => [e.start_byte, e.end_byte, e.text]).sort((a, b) => Number(a[0]) - Number(b[0])))
      .toEqual(offsets.map(start => [start, start + 10, 'new.target']))
    const ordinary = tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'a:ordinary'), direction: 'out', types: ['references'], envelope: 'full' })
    expect(ordinary.data.relationships).toEqual([])
    const out = path.join(dataDir, 'truth.json')
    execFileSync(process.execPath, [path.join(ROOT, 'bench/graph-bench/truth.mjs'), repo, out])
    const truth = JSON.parse(fs.readFileSync(out, 'utf8')) as {
      symbols: { id: string; qname: string }[]; calls: { caller: string; callee: string }[]; refs: { from: string; to: string; line: number; start_byte?: number; end_byte?: number }[]
    }
    const names = new Map(truth.symbols.map(s => [s.id, s.qname]))
    expect([...names.values()]).toContain('Base.run.visit.next')
    expect(truth.calls.filter(c => names.get(c.caller) === 'Base.constructor')).toEqual([])
    const sites = truth.refs.filter(r => r.start_byte !== undefined && r.end_byte !== undefined)
    expect(sites.map(r => [names.get(r.from), names.get(r.to), r.line, Buffer.from(source).subarray(r.start_byte, r.end_byte).toString()])).toEqual([
      ['Base.constructor', 'Base', 5, 'new.target'], ['Base.constructor', 'Base', 6, 'new.target'], ['Base.constructor', 'Base', 6, 'new.target'],
    ])
  })
})
