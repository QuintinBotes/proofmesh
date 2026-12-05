import { describe, expect, it } from 'vitest'
import { indexedRepo, tool } from './helpers.js'

const files = {
  'package.json': '{"name":"acme-orders","version":"1.0.0"}',
  'src/orders.ts': "export function submitOrder(id: string) { return send(id) }\nexport function send(body: string) { return body.length }\n",
  'src/app.ts': "import { submitOrder } from './orders'\nexport function checkout() { return submitOrder('42') }\n",
}

describe('FR11390, FR11391: trace_paths takes a file as the symbols it declares (#1160)', () => {
  it('FR11390 source_path src/app.ts finds checkout -> submitOrder -> send, as source_id checkout does', async () => {
    const { dataDir } = await indexedRepo(files)
    const target_id = { name: 'send', path: 'src/orders.ts' }
    const viaId = tool(dataDir, 'trace_paths', { source_id: { name: 'checkout', path: 'src/app.ts' }, target_id }).data as any
    const viaFile = tool(dataDir, 'trace_paths', { source_path: 'src/app.ts', target_id }).data as any
    expect(viaFile.conclusion).toBe('path_found')
    const names = (d: any) => d.paths[0].nodes.map((n: string) => d.nodes[n].name)
    expect(names(viaFile)).toEqual(['checkout', 'submitOrder', 'send'])
    expect(names(viaFile)).toEqual(names(viaId))
  }, 180000)

  it('FR11390 target_path src/orders.ts ends at a symbol the file declares', async () => {
    const { dataDir } = await indexedRepo(files)
    const d = tool(dataDir, 'trace_paths', { source_id: { name: 'checkout', path: 'src/app.ts' }, target_path: 'src/orders.ts' }).data as any
    expect(d.conclusion).toBe('path_found')
    expect(d.paths[0].nodes.map((n: string) => d.nodes[n].name)).toEqual(['checkout', 'submitOrder'])
  }, 180000)

  it('FR11390 a file over limits.max_rows symbols says only the first were traced', async () => {
    const { dataDir } = await indexedRepo(files)
    const d = tool(dataDir, 'trace_paths', { source_path: 'src/orders.ts', target_id: { name: 'send', path: 'src/orders.ts' }, limits: { max_rows: 1 } }) as any
    expect(JSON.stringify(d.limitations ?? d)).toContain('only the first 1 were traced')
  }, 180000)
})
