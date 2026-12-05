// An adapter for `.lane` files whose `def NAME` lines declare functions; a file holding `slow` takes 400 ms to analyse, any other 5 ms.
// It appends `start|end <pid> <paths> <ms>` to the file named by config.log, so a test can see when each process took each request.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
let workspace = '', log = ''
const note = (what, paths) => { if (log) fs.appendFileSync(log, `${what} ${process.pid} ${paths.join(',')} ${Date.now()}\n`) }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line)
  const reply = (result) => send({ jsonrpc: '2.0', id: req.id, result })
  if (req.method === 'initialize') {
    workspace = req.params.workspace
    log = req.params.config?.log ?? ''
    reply({ adapter: { id: 'typescript', version: '0.0.1', protocol_version: '1.0', languages: ['lane'], toolchain: {} }, capabilities: { symbols: true }, external_inputs: [] })
  } else if (req.method === 'workspace') reply({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
  else if (req.method === 'analyze') {
    const paths = req.params.paths
    note('start', paths)
    const symbols = []
    for (const p of paths) {
      const text = fs.readFileSync(path.join(workspace, p), 'utf8')
      const until = Date.now() + (text.includes('slow') ? 400 : 5)
      while (Date.now() < until) { /* analysing */ }
      let at = 0
      for (const [i, t] of text.split('\n').entries()) {
        const m = /^def (\w+)/.exec(t)
        if (m) symbols.push({ local_id: `${p}#${m[1]}`, path: p, kind: 'function', name: m[1], qualified_name: `${p}:${m[1]}`, range: { start_byte: at, end_byte: at + Buffer.byteLength(t), start_line: i + 1, end_line: i + 1 }, signature: null })
        at += Buffer.byteLength(t) + 1
      }
    }
    note('end', paths)
    reply({ symbols, relationships: [], file_results: paths.map((p) => ({ path: p, status: 'ok', capabilities: { text: 'complete', symbols: 'complete' } })), diagnostics: [] })
  } else if (req.method === 'shutdown') { reply({}); process.exit(0) }
})
