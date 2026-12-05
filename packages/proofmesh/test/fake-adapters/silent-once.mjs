// Silent during the first analyze of a workspace, as a slow batch on a loaded machine; a process started again answers it (#1144).
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
let workspace = ''
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: req.id, result })
  if (req.method === 'initialize') { workspace = req.params.workspace; reply({ adapter: { id: 'silent-once', version: '0', protocol_version: '1.0', languages: ['typescript'], toolchain: {} }, capabilities: {}, external_inputs: [] }) }
  else if (req.method === 'workspace') reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
  else if (req.method === 'analyze') {
    const mark = path.join(workspace, '.silent-once')
    if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ''); return }
    reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
  } else if (req.method === 'shutdown') { reply({}); process.exit(0) }
})
