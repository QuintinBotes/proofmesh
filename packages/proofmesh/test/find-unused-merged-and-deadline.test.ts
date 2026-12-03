import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, tool, withSteppedClock } from './helpers.js'

// #791, #798: find_unused does not list an interface merged into another declaration, and stops at timeout_ms saying so.
const MANY = Array.from({ length: 300 }, (_, i) => `export function dead${i}(): number { return ${i} }`).join('\n')
let d: string
beforeAll(async () => {
  ;({ dataDir: d } = await indexedRepo({
    'tsconfig.json': '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true }, "include": ["src"] }',
    'src/flags.ts': "declare global {\n    namespace Acme {\n        interface FlagMap {}\n        type Flag = FlagMap[keyof FlagMap];\n    }\n}\nexport function isOn(flag: Acme.Flag): boolean { return flag !== undefined }\n",
    'src/more.ts': "declare global {\n    namespace Acme {\n        interface FlagMap { beta: 'beta' }\n    }\n}\nexport {}\n",
    'src/env.ts': 'declare global {\n  interface Window { mine: number }\n}\nexport {}\n',
    'src/lonely.ts': 'export interface Lonely { a: number }\n',
    'src/many.ts': `${MANY}\n`,
  }))
}, 120000)

const unused = (extra: Record<string, unknown> = {}) => tool(d, 'find_unused', { path_prefix: 'src', ...extra })

describe('FR8530 FR8531 FR8534 find_unused does not list an interface merged into another declaration (#791)', () => {
  const groups = (name: string) => (unused({ limits: { max_rows: 1000 } }).data.symbols as Array<{ name: string; group: string }>).filter((r) => r.name === name).map((r) => r.group)
  it('FR8530 neither declaration of an interface one of them is used through is listed as unused', () => {
    expect(groups('FlagMap')).toEqual([])
  })
  it('FR8531 an interface with one declaration nothing uses is still listed as unused', () => {
    expect(groups('Lonely')).toEqual(['unused'])
  })
  it('FR8534 an interface declared in declare global, which the environment reads, is possibly used, not unused', () => {
    expect(groups('Window')).toEqual(['possibly_used'])
  })
})

describe('FR8532 FR8533 find_unused stops at its deadline and says so (#798)', () => {
  it('FR8532 with a tiny timeout it returns what it has, timed_out, with the timeout as a stop reason, a limitation and fewer candidates checked', () => {
    const full = unused()
    expect(full.completion.timed_out).toBe(false)
    const cut = withSteppedClock(() => unused({ limits: { timeout_ms: 1 } }))
    expect(cut.completion.timed_out).toBe(true)
    expect(cut.completion.stop_reasons).toContain('timeout')
    expect(cut.limitations.join('\n')).toMatch(/check stopped at timeout_ms 1 after \d+ candidates/)
    expect((cut.data.totals as { checked: number }).checked).toBeLessThan((full.data.totals as { checked: number }).checked)
  })
  it('FR8533 the default timeout leaves the answer whole', () => {
    expect(unused().completion.stop_reasons).not.toContain('timeout')
    expect((unused().data.totals as { unused: number }).unused).toBeGreaterThanOrEqual(300)
  })
})
