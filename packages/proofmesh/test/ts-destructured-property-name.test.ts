// #507: a destructured parameter's type-literal property is named by identifiers, never by the binding pattern's source text.
import { expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

it('the property of a destructured parameter is a:readItem.name, and a second one is numbered', async () => {
  const { dataDir } = await indexedRepo({
    'a.ts': 'export function readItem({ id, name }: { id: string; name: string }): string { return id + name }\nexport function readTwo({ id }: { id: string }, { id: other }: { id: string }) { return id + other }\n',
  })
  const r = tool(dataDir, 'find_symbols', { text: 'name', kinds: ['property'] })
  expect((r.data.symbols as Array<{ qualified_name: string }>).map((s) => s.qualified_name)).toEqual(['a:readItem.name'])
  const two = tool(dataDir, 'find_symbols', { text: 'id', kinds: ['property'] })
  expect((two.data.symbols as Array<{ qualified_name: string }>).map((s) => s.qualified_name).sort()).toEqual(['a:readItem.id', 'a:readTwo.id', 'a:readTwo.id~2'])
}, 120000)
