import { beforeAll, describe, expect, it } from 'vitest'
import { cli, copyTrackedFixture, tmpDir, tool } from './helpers.js'

// #752: a snapshot whose TypeScript files the syntax tier read (the adapter failed on its memory budget) resolves no call or import, so find_unused never lists TypeScript as unused. FR8074 is the trace of each behaviour below.
let d: string
let repoId: string
beforeAll(() => {
  const repo = copyTrackedFixture('ts-invoicing')
  d = tmpDir()
  expect(cli(['--data-dir', d, 'init']).status).toBe(0)
  repoId = /repo_\w+/.exec(cli(['--data-dir', d, 'repo', 'add', repo]).stdout)![0]
  expect(cli(['--data-dir', d, 'repo', 'config', repoId, '--adapter', 'typescript', '--memory-mb', '64']).status).toBe(0)
  expect(cli(['--data-dir', d, 'index', repo]).status).toBe(0)
}, 240000)

describe('#752 find_unused after a syntax-tier fallback', () => {
  it('FR8072 lists no TypeScript symbol as unused and leads with a limitation naming the fallback', () => {
    const env = tool(d, 'find_unused', {})
    const symbols = env.data.symbols as Array<{ name: string; group: string }>
    expect(symbols.length).toBeGreaterThan(0)
    expect(symbols.filter((s) => s.group === 'unused')).toEqual([])
    expect(env.limitations[0]).toMatch(/syntax tier read 6 files.*adapter_failed:typescript:memory_budget.*not evidence of non-use/)
  })

  it('FR8073 says nothing of a fallback on a snapshot the adapter analysed', () => {
    const repo = copyTrackedFixture('ts-invoicing')
    const clean = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) expect(cli(['--data-dir', clean, ...args]).status).toBe(0)
    const env = tool(clean, 'find_unused', {})
    expect(env.limitations.some((l) => /syntax tier/.test(l))).toBe(false)
    expect((env.data.symbols as Array<{ group: string }>).some((s) => s.group === 'unused')).toBe(true)
  }, 240000)
})
