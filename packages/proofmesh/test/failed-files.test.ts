import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { indexedDataDir, tmpDir, tool } from './helpers.js'

// #520: status names each failed file and why.
let d: string, locked: string
beforeAll(async () => {
  const repo = tmpDir('pm-failed-files-')
  fs.writeFileSync(path.join(repo, 'ok.ts'), 'export const a = 1\n')
  locked = path.join(repo, 'locked.ts')
  fs.writeFileSync(locked, 'export const b = 2\n')
  fs.chmodSync(locked, 0o000)
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 120000)
afterAll(() => { try { fs.chmodSync(locked, 0o644) } catch { /* gone */ } })

describe('failed files in workspace_status (#520)', () => {
  it('lists the path and the reason of a file that could not be read', () => {
    const env = tool(d, 'workspace_status')
    expect(env.coverage!.dispositions.failed).toBe(1)
    expect(env.data.failed_files).toEqual([{ path: 'locked.ts', reason: 'EACCES' }])
  })
})
