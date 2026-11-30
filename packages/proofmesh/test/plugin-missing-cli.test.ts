// #418: with no proofmesh on PATH, the plugin's session-start hook names the missing CLI and rules out its skill and commands.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { expect, test } from 'vitest'

test('session start without the CLI says the skill and commands are unavailable', () => {
  const hook = path.resolve(__dirname, '../../proofmesh-plugin/hooks/fresh.mjs')
  const r = spawnSync(process.execPath, [hook, 'session'], { input: '{"cwd":"/tmp"}', encoding: 'utf8', env: { PATH: '' } })
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext
  expect(text).toContain('proofmesh: not installed')
  expect(text).toContain('Do not use the proofmesh skill or /proofmesh:* commands in this session.')
})
