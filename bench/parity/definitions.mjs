// Compare snapshot answers at 200 evenly spaced TypeORM identifier positions with the TypeScript language service.
// Usage: node bench/parity/definitions.mjs [--data-dir <indexed parity data directory>] [--holdout]
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../../', import.meta.url))
const repo = fs.realpathSync(execFileSync('sh', [path.join(root, 'bench/parity/fixture.sh')], { encoding: 'utf8' }).trim())
const req = createRequire(path.join(root, 'packages/proofmesh/package.json'))
const { Client } = await import(req.resolve('@modelcontextprotocol/sdk/client/index.js'))
const { StdioClientTransport } = await import(req.resolve('@modelcontextprotocol/sdk/client/stdio.js'))
const cli = path.join(root, 'packages/proofmesh/bin/proofmesh.mjs')
const existing = process.argv.indexOf('--data-dir')
const data = existing < 0 ? fs.mkdtempSync(path.join(os.tmpdir(), 'pm-parity-definitions-')) : process.argv[existing + 1]
const cfg = ts.getParsedCommandLineOfConfigFile(path.join(repo, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: e => { throw Error(ts.flattenDiagnosticMessageText(e.messageText, '\n')) } })
const ls = ts.createLanguageService({ ...ts.sys, getScriptFileNames: () => cfg.fileNames, getScriptVersion: () => '1',
  getScriptSnapshot: f => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined,
  getCurrentDirectory: () => repo, getCompilationSettings: () => cfg.options, getDefaultLibFileName: ts.getDefaultLibFilePath })
const client = new Client({ name: 'parity-definitions', version: '1' })
try {
  if (existing < 0) for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) execFileSync(process.execPath, [cli, '--data-dir', data, ...args], { stdio: 'inherit' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, '--data-dir', data, 'mcp', '--tools', 'extra'], stderr: 'inherit' }))
  const program = ls.getProgram()
  const positions = []
  for (const file of cfg.fileNames.slice().sort()) {
    const sf = program.getSourceFile(file)
    if (sf.isDeclarationFile) continue
    function visit(n) {
      if (ts.isIdentifier(n)) positions.push({ sf, pos: n.getStart(sf) })
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  const holdout = process.argv.includes('--holdout')
  const sampled = holdout ? 1000 : 200
  if (positions.length < sampled) throw Error(`parity fixture has fewer than ${sampled} identifier positions`)
  let returned = 0, expected = 0, correct = 0, external = 0
  const times = [], wrong = [], missing = []
  for (let i = 0; i < sampled; i++) {
    const { sf, pos } = positions[Math.floor((i + (holdout ? 0.5 : 0)) * positions.length / sampled)]
    const lc = sf.getLineAndCharacterOfPosition(pos)
    const location = path.relative(repo, sf.fileName) + ':' + (lc.line + 1) + ':' + (lc.character + 1)
    const defs = ls.getDefinitionAtPosition(sf.fileName, pos) ?? []
    const self = defs.some(d => d.fileName === sf.fileName && d.textSpan.start <= pos && pos < d.textSpan.start + d.textSpan.length)
    const inRepo = defs.filter(d => d.fileName.startsWith(repo + path.sep) && !d.fileName.includes('/node_modules/'))
    const matches = inRepo.map(d => {
      const start = program.getSourceFile(d.fileName).getLineAndCharacterOfPosition(d.textSpan.start)
      return { path: path.relative(repo, d.fileName), line: start.line + 1, column: start.character + 1, length: d.textSpan.length }
    })
    const outside = defs.filter(d => !inRepo.includes(d))
    const eligible = !self && defs.length > 0
    if (eligible) expected++
    const start = performance.now()
    const answer = await client.callTool({ name: 'get_definitions_at', arguments: { locations: [location], envelope: 'full' } })
    times.push(performance.now() - start)
    if (answer.isError) throw Error(answer.content[0].text)
    const sites = JSON.parse(answer.content[0].text).data.results[0].sites
    const got = sites.flatMap(s => s.target ? [s.target] : s.candidates ?? []).map(({ path, line, column }) => ({ path, line, column }))
    const ext = sites.flatMap(s => s.external ? [s.external] : [])
    const externalDefinitions = outside.map(d => ({ name: d.name, file: path.basename(d.fileName) }))
    if (!got.length && !ext.length) {
      if (eligible) missing.push({ location, name: ts.getTokenAtPosition(sf, pos).getText(sf), expected: matches, externalDefinitions })
      continue
    }
    if (ext.length) external++
    const correctExternal = e => outside.some(d => {
      const sf = program.getSourceFile(d.fileName)
      if (!sf) return false
      const sym = program.getTypeChecker().getSymbolAtLocation(ts.getTokenAtPosition(sf, d.textSpan.start))
      if (!sym) return false
      const full = program.getTypeChecker().getFullyQualifiedName(sym)
      const file = d.fileName.replaceAll('\\', '/')
      if (program.isSourceFileDefaultLibrary(sf)) return e.module === path.basename(file) && e.name === full
      return file.includes('/node_modules/' + e.module + '/') && e.name === full.replace(/^"[^"]+"\./, '')
    })
    returned++
    const correctLocal = target => matches.some(m => m.path === target.path && m.line === target.line &&
      (target.column === undefined || (target.column >= m.column && target.column < m.column + m.length)))
    if (!self && got.every(correctLocal) && ext.every(correctExternal)) correct++
    else wrong.push({ location, got, ext, expected: matches, externalDefinitions, self })
  }
  const p95 = times.sort((a,b) => a-b)[Math.ceil(sampled * 0.95) - 1]
  console.log(JSON.stringify({ sampled, expected, returned, external, correct, precision: correct / returned, recall: correct / expected, p95_ms: p95, wrong, missing }, null, 2))
  if (missing.length || wrong.length || !correct || p95 >= 50) process.exitCode = 1
} finally {
  await client.close()
  ls.dispose()
  if (existing < 0) fs.rmSync(data, { recursive: true, force: true })
}
