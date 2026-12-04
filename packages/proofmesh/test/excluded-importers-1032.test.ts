import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #1032: a file over the size cap is excluded from the index, so its imports are no rows; the importers answer says so.
const NOTE = /file over the size cap is excluded from the index and cannot be checked; it may import this file/
const importers = (dataDir: string) => tool(dataDir, 'get_relationships', { path: 'a.ts', direction: 'in', types: ['imports'] }).limitations.join('\n')

describe('importers answers name files excluded for size (#1032)', () => {
  it('FR10600 FR10601 FR10602 FR10603 names an excluded file of the same language, and nothing when there is none', async () => {
    const pad = '// ' + 'x'.repeat(1_100_000) + '\n'
    const big = await indexedRepo({ 'a.ts': 'export const f = 1\n', 'small.ts': "import { f } from './a'\nexport const g = f\n", 'big.test.ts': `import { f } from './a'\nexport const h = f\n${pad}`, 'notes.py': `# ${'x'.repeat(1_100_000)}\n` })
    expect(importers(big.dataDir)).toMatch(NOTE)
    expect(importers(big.dataDir)).toMatch(/^1 file over/m)
    const none = await indexedRepo({ 'a.ts': 'export const f = 1\n', 'small.ts': "import { f } from './a'\nexport const g = f\n", 'notes.py': `# ${'x'.repeat(1_100_000)}\n` })
    expect(importers(none.dataDir)).not.toMatch(NOTE)
  }, 240000)
})
