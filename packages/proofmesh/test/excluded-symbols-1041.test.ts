import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #1041: a class in a file over the size cap is no row; inbound answers on a symbol say so, as the importers answer does (#1032).
const NOTE = /file over the size cap is excluded from the index and cannot be checked; it may implement or use this symbol/
const ask = (dataDir: string, types: string[], direction = 'in') => tool(dataDir, 'get_relationships', { subject_id: { name: 'IWidgetClient', path: 'src/iface.ts' }, direction, types }).limitations.join('\n')

describe('symbol answers name files excluded for size (#1041)', () => {
  it('FR10700 FR10701 FR10702 FR10703 FR10704 notes an excluded same-language file on inbound edges, and nothing otherwise', async () => {
    const pad = '// ' + 'x'.repeat(1_100_000) + '\n'
    const files = { 'src/iface.ts': 'export interface IWidgetClient { get(): string }\n', 'src/small.ts': "import { IWidgetClient } from './iface'\nexport class SmallWidgetClient implements IWidgetClient { get() { return '' } }\n" }
    const big = await indexedRepo({ ...files, 'src/big.ts': `import { IWidgetClient } from './iface'\nexport class BigWidgetClient implements IWidgetClient { get() { return '' } }\n${pad}`, 'notes.py': `# ${'x'.repeat(1_100_000)}\n` })
    for (const t of ['implements', 'inherits', 'calls', 'references']) expect(ask(big.dataDir, [t])).toMatch(/^1 file over/m)
    expect(ask(big.dataDir, ['implements'])).toMatch(NOTE)
    expect(ask(big.dataDir, ['implements'], 'out')).not.toMatch(NOTE)
    const none = await indexedRepo({ ...files, 'notes.py': `# ${'x'.repeat(1_100_000)}\n` })
    expect(ask(none.dataDir, ['implements'])).not.toMatch(NOTE)
  }, 240000)
})
