// #501: snapshot-format kinds (image, resource, ...) are valid in find_symbols answers and its kinds input.
import { expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

it('find_symbols returns a Dockerfile image symbol and accepts kinds: ["image"]', async () => {
  const { dataDir } = await indexedRepo({ Dockerfile: 'FROM node:20 AS build\nWORKDIR /app\nFROM build AS final\n' })
  for (const input of [{ text: 'build' }, { text: 'build', kinds: ['image'] }]) {
    const r = tool(dataDir, 'find_symbols', input)
    const { error } = r as { error?: unknown }
    expect(error, JSON.stringify(error)).toBeUndefined()
    expect((r.data.symbols as Array<{ kind: string }>).some((s) => s.kind === 'image')).toBe(true)
  }
}, 120000)
