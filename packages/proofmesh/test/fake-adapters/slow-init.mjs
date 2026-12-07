// An adapter for a made-up language whose initialize takes 2000 ms, as a large project's load does; it declares nothing.
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: req.id, result })
  if (req.method === 'initialize') setTimeout(() => reply({ adapter: { id: 'slowinit', version: '0.1.0', protocol_version: '1.0', languages: ['slowlang'], toolchain: {} }, capabilities: {}, external_inputs: [] }), 2000)
  else if (req.method === 'workspace') reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
  else if (req.method === 'analyze') reply({ symbols: [], relationships: [], file_results: req.params.paths.map((p) => ({ path: p, status: 'ok', capabilities: { text: 'complete' } })), diagnostics: [] })
  else if (req.method === 'shutdown') { reply({}); process.exit(0) }
})
