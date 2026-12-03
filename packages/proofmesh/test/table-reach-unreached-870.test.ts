import { beforeAll, describe, expect, it } from 'vitest'
import { fixtureRepo, indexedDataDir, tool } from './helpers.js'

// #870, FR9260 and FR9261 (FR9262: the entries and the changelog line). Expected answers are written by hand from fixtures/cs-ef-set, whose
// Gadgets table is read only through GenericRepo<Gadget> (a generic repository's own Set<T>()) and whose Widgets table is reached.
describe('FR9260 FR9261 get_table_reach says why a mapped table has no reach', () => {
  let d: string
  beforeAll(async () => { ({ dataDir: d } = await indexedDataDir(fixtureRepo('cs-ef-set'))) }, 240000)
  const said = (table: string) => (tool(d, 'get_table_reach', { table }) as unknown as { limitations: string[] }).limitations.join(' ')

  it('FR9260 a mapped table no endpoint or job reaches is named, with the generic repository it does not follow', () => {
    expect(said('Gadgets')).toMatch(/No endpoint or job reaches Gadgets\. Access through a generic repository is not followed/)
    expect(said('Gadgets')).toMatch(/An empty reach is not evidence that no endpoint uses the table/)
  })

  it('FR9261 a table that is reached carries no such sentence', () => {
    expect(said('Widgets')).not.toMatch(/No endpoint or job reaches/)
  })
})
