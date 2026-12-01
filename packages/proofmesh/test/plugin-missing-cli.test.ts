// #418: with no proofmesh on PATH, the plugin's session-start hook names the missing CLI and rules out its skill and commands.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from 'vitest'

test('session start without the CLI says the skill and commands are unavailable', () => {
  const hook = path.resolve(__dirname, '../../proofmesh-plugin/hooks/fresh.mjs')
  const r = spawnSync(process.execPath, [hook, 'session'], { input: '{"cwd":"/tmp"}', encoding: 'utf8', env: { PATH: '' } })
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext
  expect(text).toContain('proofmesh: not installed')
  expect(text).toContain('/mcp')
  expect(text).toContain('Do not use the proofmesh skill or /proofmesh:* commands in this session.')
})

// #557: Claude Code started the server as `stdio` once, found no such executable and cached the failure.
test('the plugin MCP server entry names an executable as its command, with the transport kept apart', () => {
  const entry = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../proofmesh-plugin/.mcp.json'), 'utf8')).mcpServers.proofmesh
  expect(entry.command).toBe('proofmesh')
  expect(['stdio', 'http', 'sse']).not.toContain(entry.command)
  expect(entry.args[0]).toBe('mcp')
  expect(entry.type === undefined || entry.type === 'stdio').toBe(true)
})
