// #992: a route exposes its action, so `exposes` asked outward from the action is empty; the answer says where the rows are.
import { describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, symbolId, tool } from './helpers.js'

describe('FR10260 FR10261 get_relationships names the direction that has the rows when the asked one has none (#992)', () => {
  it('FR10260 exposes out of a Laravel action is empty and says the routes arrive at it; FR10261 the same from a route, and in lists them', async () => {
    const { dataDir } = await indexedDataDir(fixtureRepo('laravel-routes'))
    const id = symbolId(dataDir, 'App.Http.Controllers.InvoiceController.index')
    const rel = (subject_id: string, direction: string) => tool(dataDir, 'get_relationships', { subject_id, direction, types: ['exposes'] })
    const out = rel(id, 'out')
    expect(out.data.relationships).toEqual([])
    expect(out.limitations.join(' ')).toMatch(/No exposes row leaves this symbol, but 2 arrive at it .*direction in or both/)
    const inn = rel(id, 'in')
    expect((inn.data.relationships as unknown[]).length).toBe(2)
    expect(inn.limitations.join(' ')).not.toMatch(/No exposes row/)
    const route = (inn.data.relationships as any[])[0].other.id
    expect(rel(route, 'in').limitations.join(' ')).toMatch(/No exposes row arrives at this symbol, but 1 leaves it; pass direction out/)
  }, 240000)
})
