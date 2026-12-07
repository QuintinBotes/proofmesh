// An adapter for a made-up language that says it is loading and answers its initialize at once; it declares nothing.
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: req.id, result })
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', method: 'log', params: { level: 'info', message: 'loading', initialize: { stage: 'loading', done: 0, total: 1 } } })
    reply({ adapter: { id: 'stagedinit', version: '0.1.0', protocol_version: '1.0', languages: ['stagedlang'], toolchain: {} }, capabilities: {}, external_inputs: [] })
  } else if (req.method === 'workspace') reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
  else if (req.method === 'analyze') reply({ symbols: [], relationships: [], file_results: req.params.paths.map((p) => ({ path: p, status: 'ok', capabilities: { text: 'complete' } })), diagnostics: [] })
  else if (req.method === 'shutdown') { reply({}); process.exit(0) }
})
