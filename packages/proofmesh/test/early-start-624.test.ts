import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir, withSnapshot } from './helpers.js'

const startTime = path.join(import.meta.dirname, 'fake-adapters', 'start-time.mjs')
const toolchain = (d: string) => withSnapshot(d, (db) => (JSON.parse((db.prepare("select value from meta where key = 'adapters'").get() as { value: string }).value) as Array<{ id: string; toolchain: Record<string, string> }>).find((a) => a.id === 'typescript')!.toolchain)

describe('FR11284, FR11285: a first index starts its adapters once the files are assigned, before it captures and links them (#624)', () => {
  it('FR11284 scenario 1: on a first index, helpers included, the adapter is running before the workspace is written; a later index starts it early, as before', () => {
    const repo = tmpDir('pm-repo-'), d = tmpDir()
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(repo, `f${i}.ts`), `export const f${i} = ${i}\n`)
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const env = { PROOFMESH_TS_ADAPTER: startTime, PROOFMESH_ANALYSIS_WORKERS: '2', PROOFMESH_ANALYSIS_POOL_MIN: '1' }
    const first = cli(['--data-dir', d, 'index', repo], env)
    expect(first.status, first.stderr).toBe(0)
    expect(toolchain(d).started_before_workspace).toBe('true')
    fs.writeFileSync(path.join(repo, 'f0.ts'), 'export const f0 = 100\n')
    const again = cli(['--data-dir', d, 'index', repo], env)
    expect(again.status, again.stderr).toBe(0)
    expect(toolchain(d).started_before_workspace).toBe('true')
  }, 120000)
})
