import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CAPABILITY, TOOLS } from '../src/query/tools.js'
import { indexedDataDir } from './helpers.js'
import { mcpClient } from './mcp-client.js'

// #888: FR9551 is the traceability entry and changelog line of FR9546 to FR9550.
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedDataDir()) }, 120000)

const listed = async (...options: string[]) => {
  const client: Client = await mcpClient(d, ...options)
  try { return (await client.listTools()).tools } finally { await client.close() }
}

describe('#888 every tool carries MCP annotations', () => {
  it('FR9546 every tool of every profile has annotations, so a client never has to assume the worst', async () => {
    const tools = await listed('--tools', 'all')
    expect(tools.map((t) => t.name)).toEqual([...TOOLS])
    expect(tools.filter((t) => !t.annotations).map((t) => t.name)).toEqual([])
    for (const profile of ['core', 'agent', 'evidence']) expect((await listed('--tools', profile)).filter((t) => !t.annotations).map((t) => t.name), profile).toEqual([])
  })

  it('FR9547 a query tool is read-only, not destructive and closed-world, including core and strict freshness', async () => {
    const tools = await listed('--tools', 'all')
    const reads = tools.filter((t) => CAPABILITY[t.name as keyof typeof CAPABILITY] === 'read')
    expect(reads.length).toBeGreaterThan(40)
    for (const t of reads) expect(t.annotations, t.name).toEqual(READ)
    for (const t of await listed()) expect(t.annotations, t.name).toEqual(READ)
  })

  it('FR9548 a tool that starts or stores something is not read-only, never destructive, and idempotent unless its record carries the time', async () => {
    const tools = await listed('--tools', 'all')
    const writes = tools.filter((t) => CAPABILITY[t.name as keyof typeof CAPABILITY] === 'management')
    expect(writes.map((t) => t.name).sort()).toEqual(['impact_completeness', 'prepare_verification', 'request_index', 'save_memory'])
    for (const t of writes) expect(t.annotations, t.name).toEqual({ ...WRITE, idempotentHint: t.name !== 'prepare_verification' })
  })

  it('FR9549 the editing tools, listed only on a connection that edits, change only that connection and say so', async () => {
    const client = await mcpClient(d, '--editor')
    try {
      const { tools } = await client.listTools()
      expect(tools.filter((t) => ['apply_edit', 'discard_edit'].includes(t.name)).map((t) => t.annotations)).toEqual([WRITE, WRITE])
    } finally { await client.close() }
  })

  it('FR9550 the core listing keeps at least 1,000 bytes under 20,000 with the annotations counted', async () => {
    expect(20000 - Buffer.byteLength(JSON.stringify(await listed()))).toBeGreaterThanOrEqual(1000)
  })
})
