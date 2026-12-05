// A TypeScript adapter that says, in its toolchain, whether it started before the host wrote the workspace it is given (#624), and analyses nothing.
import fs from 'node:fs'
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: req.id, result })
  if (req.method === 'initialize') reply({ adapter: { id: 'typescript', version: '0.0.1', protocol_version: '1.3', languages: ['typescript', 'javascript'], toolchain: { started_before_workspace: String(performance.timeOrigin < fs.statSync(req.params.workspace).mtimeMs) } }, capabilities: {}, external_inputs: [] })
  else if (req.method === 'shutdown') { reply({}); process.exit(0) }
  else if (req.method === 'analyze') reply({ symbols: [], relationships: [], file_results: req.params.paths.map((path) => ({ path, status: 'ok', capabilities: {} })), diagnostics: [] })
  else reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
})
