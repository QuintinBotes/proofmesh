// #989: code that only references a type or member (no call) is a dependent at depth 1 of analyze_impact, and the answer says references are not followed further.
import { describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool } from './helpers.js'

const FILES = {
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true }, include: ['src/*.ts'] }),
  'src/colour.ts': 'export class Colour { constructor(public code: string) {} }\n',
  'src/list.ts': "import { Colour } from './colour.js'\nexport class TodoList { colour: Colour | null = null }\n",
  'src/reader.ts': "import { TodoList } from './list.js'\nexport function readColour(l: TodoList) { return l.colour }\n",
}

describe('FR10265 to FR10267 analyze_impact lists code that only references the subject (#989)', () => {
  it('FR10265 a class referenced by a property type has the class that types a property with it as a dependent at depth 1; FR10266 code reaching the property by reference only is not followed; FR10267 the answer says so', async () => {
    const { dataDir } = await indexedRepo(FILES)
    const env = tool(dataDir, 'analyze_impact', { subject_ids: [symbolId(dataDir, 'src/colour:Colour')] })
    const rows = (env.data.dependents as Array<{ qualified_name: string; depth: number }>).map((d) => `${d.qualified_name}@${d.depth}`)
    expect(rows.some((r) => /src\/list:TodoList@1$/.test(r))).toBe(true)
    expect(rows.filter((r) => /readColour/.test(r))).toEqual([])
    expect(env.limitations.join(' ')).toMatch(/1 dependent only references the subject .* listed at depth 1 and not followed further; add references to types/)
    const all = tool(dataDir, 'analyze_impact', { subject_ids: [symbolId(dataDir, 'src/colour:Colour')], types: ['calls', 'references'] })
    expect(all.limitations.join(' ')).not.toMatch(/only references the subject/)
  }, 240000)
})
