import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { copyTrackedFixture, indexedDataDir, tool } from './helpers.js'

// FR8537 is the entries of FR8530 to FR8536 in policy/traceability.json. #796: when max_bytes cuts a get_table_reach answer, the pii columns go first and the reach rows, the primary answer, stay.
// fixtures/cs-ef-set with 1500 extra string properties on Widget, named so the name rules tag them as personal data.
type Table = { reach: Array<{ kind: string; qualified_name: string }>; accessors: unknown[]; pii?: { columns: unknown[]; endpoints: unknown[] } }
let d: string
beforeAll(async () => {
  const repo = copyTrackedFixture('cs-ef-set')
  const file = path.join(repo, 'src/Shop.Data/Entities.cs')
  const extra = Array.from({ length: 1500 }, (_, i) => ` public string Alt${i}Email { get; set; } = "";`).join('')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('public string Name { get; set; } = "";', `public string Name { get; set; } = "";${extra}`))
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 240000)

const ask = (limits?: Record<string, unknown>) => {
  const env = tool(d, 'get_table_reach', { table: 'Widgets', ...(limits ? { limits } : {}) })
  return { env, table: (env.data as { tables: Table[] }).tables[0]! }
}
const endpoints = (t: Table) => t.reach.filter((x) => x.kind === 'endpoint').map((x) => x.qualified_name).sort()

describe('FR8535 FR8536 get_table_reach keeps the reach rows and cuts the pii block when max_bytes cuts the answer (#796)', () => {
  it('FR8535 a max_bytes that holds the reach but not the pii columns returns both endpoints, fewer pii columns, and stop reason max_bytes', () => {
    const whole = ask({ max_bytes: 4_000_000 })
    expect(whole.env.completion.stop_reasons).toEqual([])
    const wholeColumns = whole.table.pii!.columns.length
    expect(wholeColumns).toBeGreaterThan(1000)
    const cut = ask({ max_bytes: 400_000 })
    expect(cut.env.completion.stop_reasons).toEqual(['max_bytes'])
    expect(endpoints(cut.table)).toEqual(['POST api/widgets/add', 'POST api/widgets/find'])
    expect(cut.table.accessors.length).toBe(whole.table.accessors.length)
    expect(cut.table.pii!.columns.length).toBeLessThan(wholeColumns)
  })
  it('FR8536 the default limits return the reach rows of a table with that many tagged columns', () => {
    const { table } = ask()
    expect(endpoints(table)).toEqual(['POST api/widgets/add', 'POST api/widgets/find'])
  })
})
