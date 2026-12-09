import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

// #1272: a method inside an object literal names its owner when asked for by `Owner.method` (FR12180). The C# wording (FR12181 to FR12183) is
// asserted in csharp.mvc-wrapper-1254 and csharp-di-descriptors-logs-1262.
describe('FR12180 a method inside an exported object literal names its owner', () => {
  it('answers NOT_FOUND with the owner to trace from', async () => {
    const { dataDir } = await indexedRepo({ 'src/acme.ts': 'export const AcmeService = {\n  rate() { return 1 },\n}\nexport function use() { return AcmeService.rate() }\n' })
    expect(() => tool(dataDir, 'get_symbol', { symbol_id: { name: 'AcmeService.rate', path: 'src/acme.ts' } })).toThrow(/rate is declared inside AcmeService.*trace from AcmeService/)
  })
})
