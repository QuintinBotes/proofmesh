import { afterAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #1230 (FR11822): a warm index whose tree is unchanged starts and connects to no warm adapter, since discovery shows nothing to analyse.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const warmed = (stderr: string) => [...stderr.matchAll(/"msg":"warm adapter (started|connected)".*?(?:"pid":(\d+))?\}/g)]

describe('#1230 an unchanged warm index starts no warm adapter', () => {
  it('FR11822 the first index starts one, the second finds the tree unchanged and reaches none', () => {
    const repo = fixtureRepo('ts-invoicing'), d = tmpDir('pm-warm-unchanged-')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const first = cli(['--data-dir', d, 'index', repo], WARM)
    expect(first.status, first.stderr).toBe(0)
    for (const m of first.stderr.matchAll(/"pid":(\d+)/g)) started.add(Number(m[1]))
    expect(warmed(first.stderr).length).toBeGreaterThan(0)
    const second = cli(['--data-dir', d, 'index', repo], WARM)
    expect(second.status, second.stderr).toBe(0)
    expect(second.stdout).toMatch(/unchanged/)
    expect(warmed(second.stderr)).toEqual([])
  }, 180000)
})
