// A library call keeps the overload signatures and JSDoc summary of its external symbol (#910): FR9580 to FR9587.
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, tool, withSnapshot } from './helpers.js'

const overloads = Array.from({ length: 10 }, (_, i) => `export declare function many(${Array.from({ length: i }, (_, k) => `a${k}: string`).join(', ')}): string[]`).join('\n')
const LIBRARY: Record<string, string> = {
  'node_modules/tiny-lib/package.json': JSON.stringify({ name: 'tiny-lib', version: '1.0.0', main: 'index.js', types: 'index.d.ts' }),
  'node_modules/tiny-lib/index.js': 'exports.join = () => ""\n',
  'node_modules/tiny-lib/index.d.ts': `/**
 * Joins the parts with a separator.
 *
 * A second paragraph that is not part of the summary.
 */
export declare function join(parts: string[], separator?: string): string
/** Joins a single value. */
export declare function join(part: string): string
/** Formats a value. */
export declare function pad(value: number | string | null | undefined): string
${overloads}
export declare class Box {
  /** Makes a box. */
  constructor(value: number)
  constructor(value: string, label: string)
  /** Reads the value. */
  open(): unknown
}
export declare const version: string
`,
}
const SOURCE = `import { join, pad, many, Box, version } from 'tiny-lib'
export const first = () => join(['a', 'b'], '-')
export const second = () => join('c')
export const padded = () => pad(3)
export const lots = () => many()
export const boxed = () => new Box(1).open()
export const shown = () => version
`
let d: string
type Declaration = { signature: string; doc?: string }
type External = { qualified_name: string; declarations?: Declaration[]; declaration_count?: number }
const externalId = (name: string) => withSnapshot(d, (db) => (db.prepare('select id from external_symbol where name = ?').get(name) as { id: string }).id)
const external = (name: string) => tool(d, 'get_symbol', { symbol_id: externalId(name) }).data.external as External

beforeAll(async () => {
  ;({ dataDir: d } = await indexedRepo({
    'package.json': JSON.stringify({ name: 'app', dependencies: { 'tiny-lib': '1.0.0' } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', skipLibCheck: true } }),
    'src/app.ts': SOURCE, ...LIBRARY,
  }))
}, 600000)

describe('FR9580 FR9581 get_symbol on an external symbol answers its overload signatures and JSDoc summary', () => {
  it('lists each overload sorted, printed as a local signature is, with the first paragraph of its JSDoc on one line', () => {
    const join = external('join')
    expect(join.qualified_name).toBe('tiny-lib:join')
    expect(join.declarations).toEqual([
      { signature: 'join(part: string): string', doc: 'Joins a single value.' },
      { signature: 'join(parts: string[], separator?: string | undefined): string', doc: 'Joins the parts with a separator.' },
    ])
    expect(join.declaration_count).toBeUndefined()
  })

  it('FR9582 a signature prints its union members in the fixed order of #873, and a member without a comment has no doc', () => {
    expect(external('pad').declarations).toEqual([{ signature: 'pad(value: number | string | null | undefined): string', doc: 'Formats a value.' }])
  })

  it('a class lists its constructors as `new`, a method its signature, and a whole-module import none', () => {
    expect(external('Box').declarations!.map((x) => x.signature)).toEqual(['new Box(value: number): Box', 'new Box(value: string, label: string): Box'])
    expect(external('Box').declarations![0]!.doc).toBe('Makes a box.')
    expect(external('Box.open').declarations).toEqual([{ signature: 'open(): unknown', doc: 'Reads the value.' }])
    expect(external('*').declarations).toBeUndefined()
  })
})

describe('FR9583 the declarations are bounded', () => {
  it('a member with more than 8 overloads lists 8 and counts them all', () => {
    const many = external('many')
    expect(many.declarations).toHaveLength(8)
    expect(many.declaration_count).toBe(10)
    for (const x of many.declarations!) expect(x.signature.length).toBeLessThanOrEqual(400)
  })
})

describe('FR9584 a snapshot row holds the declarations once and the id answers in lean text too', () => {
  it('has one row for join, used twice, and the lean answer lists its signatures', () => {
    expect(withSnapshot(d, (db) => db.prepare("select count(*) from external_symbol where name = 'join'").pluck().get())).toBe(1)
    const lean = tool(d, 'get_symbol', { symbol_id: externalId('join'), envelope: 'lean' }) as unknown as { text: string }
    expect(lean.text).toContain('"join(parts: string[], separator?: string | undefined): string" external doc="Joins the parts with a separator."')
  })
})

describe('FR9585 get_relationships names the declarations on the external end of a call', () => {
  it('an outbound call with include_external carries the signatures and docs of the callee', () => {
    const caller = withSnapshot(d, (db) => db.prepare("select id from symbol where name = 'first'").pluck().get() as string)
    const rows = tool(d, 'get_relationships', { subject_id: caller, direction: 'out', include_external: true }).data.relationships as Array<{ other: { kind: string; name?: string; declarations?: Declaration[] } }>
    const call = rows.find((r) => r.other.kind === 'external' && r.other.name === 'join')!
    expect(call.other.declarations!.map((x) => x.doc)).toEqual(['Joins a single value.', 'Joins the parts with a separator.'])
  })

  it('and so does the symbol card, which answers the same rows', () => {
    const caller = withSnapshot(d, (db) => db.prepare("select id from symbol where name = 'first'").pluck().get() as string)
    const rows = (tool(d, 'get_symbol_card', { symbol_id: caller }).data.outgoing as { rows: unknown[] }).rows as Array<{ other: { kind: string; name?: string; declarations?: Declaration[] } }>
    expect(rows.find((r) => r.other.kind === 'external' && r.other.name === 'join')!.other.declarations).toHaveLength(2)
  })
})

describe('FR9586 the adapter version moves with what its output means', () => {
  it('is 0.2.30 or later', () => {
    const v = /const VERSION = '([\d.]+)'/.exec(fs.readFileSync(`${ROOT}/adapters/typescript/src/main.ts`, 'utf8'))![1]!.split('.').map(Number)
    expect(v[0]! * 1e6 + v[1]! * 1e3 + v[2]!).toBeGreaterThanOrEqual(2030)
  })
})

describe('FR9587 every requirement is traced and told', () => {
  it('has a traceability entry for each of FR9580 to FR9587 and a line in the changelog', () => {
    const items = (JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'traceability.json'), 'utf8')) as { items: Record<string, string[]> }).items
    for (let n = 9580; n <= 9587; n++) expect(items[`FR${n}`], `FR${n}`).toContain('packages/proofmesh/test/ts-external-declarations-910.test.ts')
    expect(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')).toContain('(#910; FR9580 to FR9587)')
  })
})
