import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

describe('FR10854 to FR10858 get_external_usage names a package that is imported but not installed (#1076)', () => {
  it('FR10854 FR10855 FR10856 FR10857 FR10858 FR12273 an empty answer for such a package says it is imported by N files but not installed; an unrelated module gets no such line', async () => {
    const { dataDir } = await indexedRepo({
      'package.json': JSON.stringify({ name: 'acme-app', dependencies: { 'fancy-query': '1.0.0' } }),
      'src/query.ts': "import { useFancyQuery, FancyClient } from 'fancy-query';\nexport const q = () => useFancyQuery('k');\nexport const c = new FancyClient();\n",
      'src/other.ts': "import { x } from 'fancy-query/extra';\nexport const y = x;\n",
    })
    const text = tool(dataDir, 'get_external_usage', { module: 'fancy-query' }).limitations.join('\n')
    expect(text).toContain('fancy-query is imported by 2 files but not installed')
    const rows = tool(dataDir, 'get_external_usage', { module: 'fancy-query' }).data.groups as Array<Record<string, unknown>>
    expect(rows.map((r) => [r.module, r.key, r.call_sites, r.resolution, r.reason]).sort()).toEqual([['fancy-query', 'FancyClient', 1, 'unresolved', 'dependency_missing'], ['fancy-query', 'useFancyQuery', 1, 'unresolved', 'dependency_missing']])
    expect(tool(dataDir, 'get_external_usage', { module: 'nothing-here' }).limitations.join('\n')).not.toContain('not installed')
  }, 180000)
})
