import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, symbolId, tool, withSnapshot } from './helpers.js'

describe('FR3009 explicit TypeScript constructors', () => {
  it('groups overloads, cites body dependencies and distinguishes construction from class usage', async () => {
    const source = `export interface Dep { ok: boolean }
function use(dep: Dep) { return dep.ok }
export class Base {
  constructor(dep: Dep)
  constructor(dep: Dep, n: number)
  constructor(public dep: Dep, n = 0) { use(dep) }
}
export class Child extends Base {
  constructor(x: Dep) { super(x) }
}
export declare class Ambient {
  constructor(n: number)
  constructor(s: string)
}
export class Implicit extends Base {}
export function make(d: Dep) { return [new Base(d), new Child(d), new Ambient(2), new Implicit(d)] }
`
    const { repo, dataDir } = await indexedRepo({ 'a.ts': source, 'tsconfig.json': '{"include":["a.ts"]}' })
    withSnapshot(dataDir, db => {
      expect(db.prepare("select qualified_name, start_line from symbol where kind='constructor' order by qualified_name").all()).toEqual([
        { qualified_name: 'a:Ambient.constructor', start_line: 12 },
        { qualified_name: 'a:Base.constructor', start_line: 6 },
        { qualified_name: 'a:Child.constructor', start_line: 9 },
      ])
      const edges = db.prepare(`select s.qualified_name as source, t.qualified_name as target, a.type, a.detail,
        e.start_line as line, e.start_byte as start, e.end_byte as end from assertion a
        join symbol s on s.id=a.source_id join symbol t on t.id=a.target_id
        join assertion_evidence ae on ae.assertion_id=a.id join evidence e on e.id=ae.evidence_id`).all() as
        { source: string; target: string; type: string; detail: string; line: number; start: number; end: number }[]
      const calls = edges.filter(e => e.type === 'calls')
      expect(calls.map(e => [e.source, e.target, source.slice(e.start, e.end)].join(' ')).sort()).toEqual([
        'a:Base.constructor a:use use(dep)', 'a:Child.constructor a:Base.constructor super(x)',
        'a:make a:Ambient.constructor new Ambient(2)', 'a:make a:Base.constructor new Base(d)',
        'a:make a:Child.constructor new Child(d)', 'a:make a:Implicit new Implicit(d)',
      ].sort())
      expect(edges.filter(e => e.type === 'references' && e.target === 'a:Base').map(e => e.source)).toEqual(expect.arrayContaining(['a:Child', 'a:Child.constructor', 'a:make']))
      expect(edges.filter(e => e.type === 'references' && e.target === 'a:Dep' && e.line === 6).map(e => e.source)).toEqual(['a:Base'])
      expect(db.prepare("select kind from symbol where qualified_name='a:Base.dep'").get()).toEqual({ kind: 'property' })
    })
    const id = symbolId(dataDir, 'a:Base.constructor')
    const incoming = tool(dataDir, 'get_relationships', { subject_id: id, direction: 'in', types: ['calls'] })
    const users = incoming.data.relationships as Array<{ other: { qualified_name: string } }>
    expect(users.map(row => row.other.qualified_name).sort()).toEqual(['a:Child.constructor', 'a:make'])
    const truthFile = path.join(dataDir, 'truth.json')
    execFileSync(process.execPath, [path.join(ROOT, 'bench/graph-bench/truth.mjs'), repo, truthFile])
    const truth = JSON.parse(fs.readFileSync(truthFile, 'utf8')) as {
      symbols: { id: string; qname: string; kind: string }[]; calls: { caller: string; callee: string }[]
    }
    const constructors = truth.symbols.filter(s => s.kind === 'constructor')
    expect(constructors.map(s => s.qname).sort()).toEqual(['Ambient.constructor', 'Base.constructor', 'Child.constructor'])
    const names = new Map(truth.symbols.map(s => [s.id, s.qname]))
    expect(truth.calls.filter(c => names.get(c.callee) === 'Base.constructor').map(c => names.get(c.caller)).sort()).toEqual(['Child.constructor', 'make'])
  })
})
