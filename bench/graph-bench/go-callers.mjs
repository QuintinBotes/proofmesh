// Read each pinned target through the same MCP tool available to an agent.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { McpClient } from './mcp-client.mjs'

const [data, repo, tier] = process.argv.slice(2)
const cli = fileURLToPath(new URL('../../packages/proofmesh/bin/proofmesh.mjs', import.meta.url))
const { go } = JSON.parse(fs.readFileSync(new URL('./corpus.json', import.meta.url)))
const client = new McpClient(process.execPath, [cli, '--data-dir', data, 'mcp'], { cwd: repo })
const answers = {}
try {
  await client.init()
  for (const [id, { key, symbol }] of Object.entries(go.questions)) {
    const lookup = await client.call('get_symbol', { key, envelope: 'full' })
    const target = lookup.json?.data?.symbol
    if (lookup.isError || target?.stable_key !== key || (target.detail?.scip ?? null) !== (tier === 'scip' ? symbol : null)) {
      throw new Error(`${id} target missing or indexed in the wrong tier: ${key}`)
    }
    const result = await client.call('get_relationships', {
      key, snapshot_id: lookup.json.snapshot.id, direction: 'in', types: ['calls'], include_tests: true, envelope: 'full',
      limits: { max_rows: 2000, max_bytes: 5_000_000 },
    })
    if (result.error || result.isError || !result.json?.data || result.json.completion.truncated) {
      throw new Error(`${id} incomplete: ${result.text.slice(0, 500)}`)
    }
    answers[id] = { bytes: result.bytes, ms: result.ms, snapshot: result.json.snapshot.id, rows: result.json.data.relationships }
  }
  console.log(JSON.stringify(answers))
} finally {
  await client.close()
}
