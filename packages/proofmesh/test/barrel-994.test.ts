import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexedRepo, ROOT, symbolId, tool } from './helpers.js'

describe('#994 a barrel re-export is a reference', () => {
  it('FR10353 FR10355 export { x } from "./y", also renamed, is a reference to x from the barrel', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': '{"name":"x"}',
      'tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src"]}',
      'src/y.ts': 'export function pretty(a: string) { return a }\nexport function lonely() {}\nexport function never() {}\n',
      'src/index.ts': 'export { pretty } from "./y"\nexport { lonely as renamed } from "./y"\n',
    })
    const refs = (name: string) => (tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, `src/y:${name}`), direction: 'in', types: ["references"] }).data as { relationships: Array<{ other: { path: string } }> }).relationships.map((r) => r.other.path)
    expect([refs('pretty'), refs('lonely'), refs('never')]).toEqual([['src/index.ts'], ['src/index.ts'], []])
  }, 240000)

  it('FR10354 FR10355 the TypeScript adapter is at least 0.2.37', () => {
    const version = /^const VERSION = '([\d.]+)'/m.exec(fs.readFileSync(path.join(ROOT, 'adapters', 'typescript', 'src', 'main.ts'), 'utf8'))![1]!.split('.').map(Number)
    expect(version[0]! * 1e6 + version[1]! * 1e3 + version[2]!).toBeGreaterThanOrEqual(2037)
  })

  it('FR10714 FR10715 FR10716 a re-export is not a dependent: analyze_impact skips the barrel, get_relationships still shows it', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': '{"name":"x"}',
      'tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src"]}',
      'src/y.ts': 'export function pretty(a: string) { return a }\n',
      'src/index.ts': 'export { pretty } from "./y"\n',
      'src/use.ts': 'import { pretty } from "./index"\nexport function show() { return pretty("a") }\n',
    })
    const id = symbolId(dataDir, 'src/y:pretty')
    const names = (tool(dataDir, 'analyze_impact', { subject_ids: [id] }).data.dependents as Array<{ name: string }>).map((d) => d.name)
    expect(names).toEqual(['show'])
    const refs = (tool(dataDir, 'get_relationships', { subject_id: id, direction: 'in', types: ['references'] }).data as { relationships: Array<{ other: { path: string } }> }).relationships.map((r) => r.other.path)
    expect(refs).toEqual(['src/index.ts'])
  }, 240000)
})
