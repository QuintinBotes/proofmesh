// A13, FR041: configuration proposals for MCP clients. Printed by default; written only to the one file asked for, merging with
// what is there, never silently editing a client's settings.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser'
import { ProofmeshError } from '../core/errors.js'

const CLIENTS = ['claude-code', 'codex', 'cursor', 'vscode', 'gemini']
const USAGE = `usage: proofmesh mcp-config [--client ${CLIENTS.join('|')}] [--scope project|user] [--write [<file>]]`

/** Where each client reads a registration (#889): its name, project file, user file and the JSON key that holds its servers. */
const VSCODE_USER = process.platform === 'darwin' ? '~/Library/Application Support/Code/User/mcp.json' : process.platform === 'win32' ? '%APPDATA%\\Code\\User\\mcp.json' : '~/.config/Code/User/mcp.json'
const FILES: Record<string, { name: string; project: string; user: string; key?: string; stdio?: boolean }> = {
  'claude-code': { name: 'Claude Code', project: '.mcp.json', user: '~/.claude.json', key: 'mcpServers' },
  cursor: { name: 'Cursor', project: '.cursor/mcp.json', user: '~/.cursor/mcp.json', key: 'mcpServers' },
  // VS Code reads `servers`, not `mcpServers`, and wants the transport named; a wrong key fails silently there.
  vscode: { name: 'VS Code', project: '.vscode/mcp.json', user: VSCODE_USER, key: 'servers', stdio: true },
  gemini: { name: 'Gemini CLI', project: '.gemini/settings.json', user: '~/.gemini/settings.json', key: 'mcpServers' },
  codex: { name: 'Codex', project: '.codex/config.toml', user: '~/.codex/config.toml' },
}
type Server = { command: string; args: string[] }

/** The command that starts this installation's MCP server, with the data directory only when one was chosen explicitly. */
export function serverCommand(dataDirFlag: string | undefined): Server {
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'proofmesh.mjs')
  const bin = fs.existsSync(cli) ? cli : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'proofmesh.mjs')
  return { command: 'node', args: [bin, ...(dataDirFlag ? ['--data-dir', dataDirFlag] : []), 'mcp'] }
}

/** The entry a client's file holds under its servers key. */
const entry = (client: string, server: Server) => ({ ...(FILES[client]!.stdio ? { type: 'stdio' } : {}), command: server.command, args: server.args })
const tomlTable = (server: Server) => `[mcp_servers.proofmesh]\ncommand = ${JSON.stringify(server.command)}\nargs = [${server.args.map((a) => JSON.stringify(a)).join(', ')}]\n`

export function render(client: string, scope: string, server: Server): string {
  const f = FILES[client]
  if (!f) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
  const file = scope === 'project' ? f.project : f.user
  if (client === 'claude-code') {
    const q = (s: string) => (/[\s"']/.test(s) ? JSON.stringify(s) : s)
    const add = `claude mcp add -s ${scope} proofmesh -- ${[server.command, ...server.args].map(q).join(' ')}`
    const json = JSON.stringify({ mcpServers: { proofmesh: entry(client, server) } }, null, 2)
    return `# Claude Code (${scope} scope). Either run:\n${add}\n# or merge into ${scope === 'project' ? '.mcp.json in the repository' : file}:\n${json}\n`
  }
  if (client === 'codex') return `# Codex: add to ${file}\n${tomlTable(server)}`
  return `# ${f.name} (${scope} scope): merge into ${file}\n${JSON.stringify({ [f.key!]: { proofmesh: entry(client, server) } }, null, 2)}\n`
}

/**
 * Adds proofmesh to the client's project file, keeping every other server, comment and setting in it; refuses a file it cannot parse.
 * shortcut: a Codex file is not parsed as TOML, only its table headers are checked and its proofmesh tables replaced; upgrade when a TOML parser is a dependency.
 */
export function writeClientFile(client: string, file: string, server: Server): void {
  const f = FILES[client]!
  if (path.basename(file) !== path.basename(f.project)) throw new ProofmeshError('INVALID_ARGUMENT', `--write takes ${client}'s ${path.basename(f.project)}; other client files are printed, not edited (FR041)`)
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  let out: string
  if (client === 'codex') {
    const bad = text.split('\n').find((l) => /^\s*\[/.test(l) && !/^\s*\[\[?\s*[\w'"-]+(\s*\.\s*[\w'"-]+)*\s*\]\]?\s*(#.*)?$/.test(l))
    if (bad !== undefined) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a TOML file proofmesh can edit (line "${bad.trim()}"); nothing was written`)
    // Drop an earlier proofmesh table and its sub-tables (.env), then append the current one.
    let skipping = false
    const kept = text.split('\n').filter((l) => {
      const h = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(l)
      if (h) skipping = /^mcp_servers\s*\.\s*["']?proofmesh["']?(\s*\.|$)/.test(h[1]!)
      return !skipping
    }).join('\n').replace(/\s+$/, '')
    out = (kept ? kept + '\n\n' : '') + tomlTable(server)
  } else {
    const errors: ParseError[] = []
    const json: unknown = text.trim() ? parse(text, errors, { allowTrailingComma: true }) : {}
    if (errors.length || !json || typeof json !== 'object' || Array.isArray(json)) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a JSON object proofmesh can edit; nothing was written`)
    const base = text.trim() ? text : '{}'
    out = applyEdits(base, modify(base, [f.key!, 'proofmesh'], entry(client, server), { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } }))
    if (!out.endsWith('\n')) out += '\n'
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, out)
}

export function runMcpConfig(dataDirFlag: string | undefined, rest: string[], take: (args: string[], flag: string) => string | undefined): number {
  const opts = [...rest]
  // --write alone writes the client's project file under the current directory; --write <file> names the file.
  const i = opts.indexOf('--write'), next = opts[i + 1]
  const writing = i >= 0
  const write = writing && next !== undefined && !next.startsWith('--') ? take(opts, '--write') : undefined
  if (writing && write === undefined) opts.splice(i, 1)
  const client = take(opts, '--client') ?? 'claude-code', scope = take(opts, '--scope') ?? 'project'
  if (!['project', 'user'].includes(scope) || !CLIENTS.includes(client) || opts.length) throw new ProofmeshError('INVALID_ARGUMENT', USAGE)
  const server = serverCommand(dataDirFlag)
  if (writing) {
    if (scope === 'user') throw new ProofmeshError('INVALID_ARGUMENT', `${FILES[client]!.user} is a user-level file: it is printed, not edited (FR041)`)
    const file = path.resolve(write ?? FILES[client]!.project)
    writeClientFile(client, file, server)
    console.log(`proofmesh added to ${file}; other servers in it are kept`)
    return 0
  }
  process.stdout.write(render(client, scope, server))
  return 0
}
