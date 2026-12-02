import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tmpDir } from './helpers.js'

const DIR = path.join(import.meta.dirname, '../../../bench/graph-bench')
const HOLD = 'import sys,time; sys.path.insert(0, sys.argv[1])\nfrom bench_lock import bench_lock\nwith bench_lock():\n print("held", flush=True); time.sleep(60)'
const WAIT = 'import sys; sys.path.insert(0, sys.argv[1])\nfrom bench_lock import bench_lock\nwith bench_lock(): print("acquired")'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const run = (code: string, lock: string, wait: string) => spawnSync('python3', ['-B', '-c', code, DIR], { encoding: 'utf8', env: { ...process.env, PROOFMESH_BENCH_LOCK: lock, PROOFMESH_BENCH_LOCK_WAIT: wait } })
const hold = (lock: string, viaShell = false) => new Promise<{ pid: number, stop: () => void }>((resolve) => {
  const env = { ...process.env, PROOFMESH_BENCH_LOCK: lock }
  // a shell running the holder as its child: killing the shell orphans the holder
  const child = viaShell
    ? spawn('sh', ['-c', 'python3 -B -c "$0" "$1"; true', HOLD, DIR], { env, stdio: ['ignore', 'pipe', 'ignore'] })
    : spawn('python3', ['-B', '-c', HOLD, DIR], { env, stdio: ['ignore', 'pipe', 'ignore'] })
  child.stdout!.once('data', () => resolve({ pid: child.pid!, stop: () => child.kill() }))
})

describe('the shared benchmark lock (#818)', () => {
  it('names its holder when the bounded wait ends, and is free once the holder is gone', async () => {
    const lock = path.join(tmpDir(), 'lock')
    const holder = await hold(lock)
    expect(fs.readFileSync(lock, 'utf8')).toMatch(new RegExp(`^pid ${holder.pid}, started \\S+, command: `))
    const t = Date.now(), waiter = run(WAIT, lock, '2')
    expect(Date.now() - t).toBeGreaterThanOrEqual(1900)
    expect(waiter.status).not.toBe(0)
    expect(waiter.stderr).toContain(`pid ${holder.pid}`)
    expect(waiter.stderr).toContain('PROOFMESH_BENCH_LOCK')
    holder.stop()
    await sleep(500)
    expect(run(WAIT, lock, '2').stdout).toBe('acquired\n')
  }, 30_000)

  it('releases when the holder\'s parent exits', async () => {
    const lock = path.join(tmpDir(), 'lock')
    const holder = await hold(lock, true)
    expect(run(WAIT, lock, '1').status).not.toBe(0)
    process.kill(holder.pid, 'SIGKILL') // the shell: its python child is orphaned
    await sleep(2500)
    expect(run(WAIT, lock, '2').stdout).toBe('acquired\n')
  }, 30_000)
})
