import { describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool } from './helpers.js'

describe('FR3028 TypeScript navigation with repeated method implementations', () => {
  it('publishes the snapshot and locates both selected signatures (#506)', async () => {
    const { dataDir } = await indexedRepo({
      'a.ts': [
        'export class C1 {',
        '  bazz(n: number): string;',
        '  bazz(s: string): string;',
        '  bazz(p: number | string): string { return p.toString(); }',
        '  bazz(p: Function): string { return p.toString(); }',
        '}',
        'export const use = (c: C1) => [c.bazz(1), c.bazz("s")]',
      ].join('\n'),
    })
    const id = symbolId(dataDir, 'a:C1.bazz')
    const { results } = tool(dataDir, 'get_definitions_at', {
      locations: ['a.ts:7'], name: 'bazz', envelope: 'full',
    }).data
    expect(results).toMatchObject([{
      sites: [
        { target: { id, path: 'a.ts', line: 2, column: 3 } },
        { target: { id, path: 'a.ts', line: 3, column: 3 } },
      ],
    }])
  })
})
