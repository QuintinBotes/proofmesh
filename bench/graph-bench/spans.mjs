// The symbol whose declaration span holds each path:line of one snapshot, through MCP only, as ask.mjs finds a question's target. The syntax
// tier's symbol score uses it: a compiler declares a method at its name, and a symbol's span begins at its attributes or decorators.
//   node spans.mjs <data-dir> <repo> <locations.json>   (a list of "path:line"; prints {location: {kind, start_line, end_line} | null})
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { McpClient } from './mcp-client.mjs'

const [data, repo, file] = process.argv.slice(2)
const locations = JSON.parse(fs.readFileSync(file))
const cli = fileURLToPath(new URL('../../packages/proofmesh/bin/proofmesh.mjs', import.meta.url))
const client = new McpClient(process.execPath, [cli, '--data-dir', data, 'mcp', '--tools', 'core,extra'], { cwd: repo })
try {
  await client.init()
  const found = {}
  for (let i = 0; i < locations.length; i += 100) {
    const r = await client.call('get_symbols_at', { envelope: 'full', locations: locations.slice(i, i + 100), limits: { max_rows: 100 } })
    if (r.error || r.isError || !r.json?.data) throw new Error(`get_symbols_at failed: ${r.text.slice(0, 500)}`)
    for (const x of r.json.data.results) found[x.location] = x.symbol ? { kind: x.symbol.kind, start_line: x.symbol.start_line, end_line: x.symbol.end_line } : null
  }
  console.log(JSON.stringify(found))
} finally {
  await client.close()
}
