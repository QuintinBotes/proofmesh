import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #1230 (FR11821): an exact-name find_symbols answer lists a declaration in test code after the production ones, as get_relationships orders tests.
const files = {
  'a/greet.spec.ts': 'export function greet(): string { return "spec" }\n',
  'z/greet.ts': 'export function greet(): string { return "prod" }\n',
}

describe('#1230 find_symbols ranks test declarations after production ones', () => {
  it('FR11821 the spec file declaration comes last, and include_tests false leaves it out', async () => {
    const { dataDir } = await indexedRepo(files)
    const paths = (input: object) => ((tool(dataDir, 'find_symbols', { text: 'greet', kinds: ['function'], ...input }).data as any).symbols as Array<{ path: string }>).map((s) => s.path)
    expect(paths({})).toEqual(['z/greet.ts', 'a/greet.spec.ts'])
    expect(paths({ include_tests: false })).toEqual(['z/greet.ts'])
  }, 180000)
})
