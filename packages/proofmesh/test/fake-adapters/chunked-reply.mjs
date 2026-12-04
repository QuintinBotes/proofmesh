// An adapter whose analyze reply is one line of about 3 MB, written in 4 KB pieces a tick apart, so the host reads it as hundreds of chunks.
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: req.id, result })
  if (req.method === 'initialize') reply({ adapter: { id: 'chunked', version: '0', protocol_version: '1.6', languages: ['typescript'], toolchain: {} }, capabilities: {}, external_inputs: [] })
  else if (req.method === 'analyze') {
    const diagnostics = Array.from({ length: 20000 }, (_, i) => ({ level: 'info', message: `note ${i} é ${'x'.repeat(100)}` }))
    const text = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { symbols: [], relationships: [], file_results: [], diagnostics } }) + '\n'
    let at = 0
    const next = () => { if (at >= text.length) return; process.stdout.write(text.slice(at, at += 4096)); setImmediate(next) }
    next()
  } else if (req.method === 'shutdown') { reply({}); process.exit(0) }
  else reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
})
