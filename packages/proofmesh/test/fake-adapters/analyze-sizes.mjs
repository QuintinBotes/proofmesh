// A TypeScript adapter that appends the number of files of each analyze request to $HOME/sizes.log, and analyses nothing (#32).
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: req.id, result })
  if (req.method === 'initialize') reply({ adapter: { id: 'typescript', version: '0.0.1', protocol_version: '1.3', languages: ['typescript', 'javascript'], toolchain: {} }, capabilities: {}, external_inputs: [] })
  else if (req.method === 'shutdown') { reply({}); process.exit(0) }
  else if (req.method === 'analyze') { fs.appendFileSync(path.join(process.env.HOME, 'sizes.log'), `${req.params.paths.length}\n`); reply({ symbols: [], relationships: [], file_results: req.params.paths.map((path) => ({ path, status: 'ok', capabilities: {} })), diagnostics: [] }) }
  else reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
})
