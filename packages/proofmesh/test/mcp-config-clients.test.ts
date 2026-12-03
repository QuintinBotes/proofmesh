import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { parse } from 'jsonc-parser'
import { describe, expect, it } from 'vitest'
import { CLI, tmpDir } from './helpers.js'

// #889: FR9561 is the traceability entry and changelog line of FR9554 to FR9560.
const run = (args: string[], cwd?: string) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd })
const entryOf = (stdout: string) => JSON.parse(stdout.slice(stdout.indexOf('{')))

describe('#889 mcp-config prints and writes a registration for Cursor, VS Code and Gemini CLI', () => {
  it('FR9554 --client cursor and gemini print an mcpServers entry that starts this installation, at the project or the user file', () => {
    for (const [client, project, user] of [['cursor', '.cursor/mcp.json', '~/.cursor/mcp.json'], ['gemini', '.gemini/settings.json', '~/.gemini/settings.json']] as const) {
      const p = run(['mcp-config', '--client', client])
      expect(p.status).toBe(0)
      expect(p.stdout.split('\n')[0]).toContain(`merge into ${project}`)
      const { mcpServers } = entryOf(p.stdout)
      expect(mcpServers.proofmesh.command).toBe('node')
      expect(path.isAbsolute(mcpServers.proofmesh.args[0])).toBe(true)
      expect(mcpServers.proofmesh.args.at(-1)).toBe('mcp')
      expect(run(['mcp-config', '--client', client, '--scope', 'user']).stdout.split('\n')[0]).toContain(`merge into ${user}`)
    }
  })

  it('FR9555 --client vscode prints servers (not mcpServers) with type stdio, and names the user profile file for --scope user', () => {
    const p = run(['mcp-config', '--client', 'vscode'])
    const json = entryOf(p.stdout)
    expect(p.stdout.split('\n')[0]).toContain('merge into .vscode/mcp.json')
    expect(Object.keys(json)).toEqual(['servers'])
    expect(json.servers.proofmesh).toMatchObject({ type: 'stdio', command: 'node' })
    expect(run(['mcp-config', '--client', 'vscode', '--scope', 'user']).stdout.split('\n')[0]).toMatch(/merge into .*Code[\\/]User[\\/]mcp\.json/)
  })

  it('FR9556 --client codex --write writes .codex/config.toml, replacing an earlier proofmesh table and keeping the rest', () => {
    const dir = tmpDir('pm-mcp-')
    const file = path.join(dir, '.codex', 'config.toml')
    expect(run(['mcp-config', '--client', 'codex', '--write'], dir).status).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^\[mcp_servers\.proofmesh\]\ncommand = "node"\nargs = \[".*proofmesh\.mjs", "mcp"\]\n$/)
    fs.writeFileSync(file, 'model = "x"\n\n[mcp_servers.other]\ncommand = "y"\n\n[mcp_servers.proofmesh]\ncommand = "old"\nargs = []\n\n[mcp_servers.proofmesh.env]\nA = "1"\n\n[tui]\nk = 1\n')
    expect(run(['mcp-config', '--client', 'codex', '--write', file]).status).toBe(0)
    const toml = fs.readFileSync(file, 'utf8')
    expect(toml).toContain('model = "x"')
    expect(toml).toContain('[mcp_servers.other]\ncommand = "y"')
    expect(toml).toContain('[tui]\nk = 1')
    expect(toml).not.toContain('"old"')
    expect(toml).not.toContain('proofmesh.env')
    expect(toml.match(/\[mcp_servers\.proofmesh\]/g)).toHaveLength(1)
  })

  it('FR9557 --write with no file writes the client project file under the current directory, creating its folder', () => {
    const dir = tmpDir('pm-mcp-')
    for (const [client, file, key] of [['cursor', '.cursor/mcp.json', 'mcpServers'], ['vscode', '.vscode/mcp.json', 'servers'], ['gemini', '.gemini/settings.json', 'mcpServers'], ['claude-code', '.mcp.json', 'mcpServers']] as const) {
      expect(run(['mcp-config', '--client', client, '--write'], dir).status, client).toBe(0)
      expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))[key])).toEqual(['proofmesh'])
    }
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.vscode/mcp.json'), 'utf8')).servers.proofmesh.type).toBe('stdio')
  })

  it('FR9558 --write merges into an existing file: other servers, other settings and comments stay, and a second write changes nothing', () => {
    const dir = tmpDir('pm-mcp-'), file = path.join(dir, '.vscode', 'mcp.json')
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, '{\n  // keep me\n  "inputs": [],\n  "servers": { "other": { "type": "stdio", "command": "x", }, },\n}\n')
    expect(run(['mcp-config', '--client', 'vscode', '--write'], dir).status).toBe(0)
    const once = fs.readFileSync(file, 'utf8')
    expect(once).toContain('// keep me')
    expect(once).toContain('"inputs": []')
    expect(Object.keys(parse(once).servers)).toEqual(['other', 'proofmesh'])
    expect(run(['mcp-config', '--client', 'vscode', '--write'], dir).status).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe(once)
  })

  it('FR9559 --write refuses a file it cannot parse and leaves it as it was', () => {
    const dir = tmpDir('pm-mcp-')
    for (const [client, file, text] of [['cursor', '.cursor/mcp.json', '{ "mcpServers": '], ['gemini', '.gemini/settings.json', '[1]'], ['codex', '.codex/config.toml', '[mcp_servers\nx = 1\n']] as const) {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), text)
      const r = run(['mcp-config', '--client', client, '--write'], dir)
      expect(r.status, client).not.toBe(0)
      expect(r.stderr, client).toMatch(/nothing was written/)
      expect(fs.readFileSync(path.join(dir, file), 'utf8')).toBe(text)
    }
  })

  it('FR9560 --write edits only a project file: a user-level scope, another client\'s file and an unknown client are refused', () => {
    const dir = tmpDir('pm-mcp-')
    expect(run(['mcp-config', '--client', 'cursor', '--scope', 'user', '--write'], dir).stderr).toMatch(/user-level file: it is printed, not edited \(FR041\)/)
    expect(run(['mcp-config', '--client', 'cursor', '--write', path.join(dir, '.mcp.json')], dir).stderr).toMatch(/printed, not edited \(FR041\)/)
    expect(run(['mcp-config', '--client', 'zed'], dir).status).not.toBe(0)
    expect(fs.readdirSync(dir)).toEqual([])
  })
})
