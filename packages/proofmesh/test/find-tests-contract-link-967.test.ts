import { beforeAll, describe, expect, it } from 'vitest'
import { indexedRepo, symbolId, tool } from './helpers.js'

// FR10035: a client linked to a server handler by a contract match (http_route) does not run it, so its test is not a test of the handler.
const TS = JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true }, include: ['*.ts'] })
const SERVER = ['from fastapi import FastAPI', '', 'app = FastAPI()', '', '', '@app.post("/api/orders")', 'def place_order():', '    return []', ''].join('\n')
const CLIENT = "export const place = () => fetch('/api/orders', { method: 'POST' })\n"
const CLIENT_TEST = "import { place } from './client'\nexport function placesAnOrder() { return place() }\n"

describe('FR10035 find_tests does not follow a client-to-server contract link', () => {
  let dataDir = ''
  beforeAll(async () => {
    ;({ dataDir } = await indexedRepo({ 'tsconfig.json': TS, 'client.ts': CLIENT, 'client.test.ts': CLIENT_TEST, 'server.py': SERVER }))
  }, 240000)
  const testsOf = (id: string) => (tool(dataDir, 'find_tests', { subject_ids: [id], envelope: 'full' }).data as { tests: Array<{ name: string }> }).tests.map((t) => t.name)

  it('the client is linked to the handler, and the client has its test', () => {
    const inbound = tool(dataDir, 'get_relationships', { subject_id: symbolId(dataDir, 'server:place_order'), direction: 'in', types: ['dispatches_to'], envelope: 'full' }).data as { relationships: Array<{ origin: string; other: { qualified_name: string } }> }
    expect(inbound.relationships.map((r) => [r.origin, r.other.qualified_name])).toEqual([['contract_match', 'client:place']])
    expect(testsOf(symbolId(dataDir, 'client:place'))).toContain('placesAnOrder')
  })

  it('find_tests on the server handler lists no test of the client', () => {
    expect(testsOf(symbolId(dataDir, 'server:place_order'))).not.toContain('placesAnOrder')
  })
})
