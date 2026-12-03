import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { typescriptAdapterPath } from '../src/indexer/adapter-host.js'
import { cli, FIXTURE, tmpDir } from './helpers.js'

// FR8300 to FR8304 (#624): the TypeScript adapter's files are shared between several processes of it, and every adapter loads its project at once.
const ID = /snap_[0-9a-f]+/
const build = (env: Record<string, string>) => {
  const d = tmpDir()
  expect(cli(['--data-dir', d, 'init']).status).toBe(0)
  expect(cli(['--data-dir', d, 'repo', 'add', FIXTURE]).status).toBe(0)
  const out = cli(['--data-dir', d, 'index', FIXTURE], { PROOFMESH_LOG_LEVEL: 'debug', ...env })
  expect(out.status).toBe(0)
  const id = out.stdout.match(ID)![0]
  return { id, out, dump: cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]).stdout }
}
// Two files to a request and one to a helper's share, so a four-file fixture is split between all the processes.
const SPLIT = { PROOFMESH_ANALYSIS_POOL_MIN: '1', PROOFMESH_ANALYZE_CHUNK: '2' }

describe('#624 analysis workers', () => {
  const alone = build({ PROOFMESH_ANALYSIS_WORKERS: '1', ...SPLIT })

  it('FR8300: helper processes share the chunks and seal the same snapshot, byte for byte, as one process does', () => {
    const shared = build({ PROOFMESH_ANALYSIS_WORKERS: '3', ...SPLIT })
    expect(shared.out.stderr).toContain('analysis helpers started')
    expect(alone.out.stderr).not.toContain('analysis helpers started')
    expect(shared.id).toBe(alone.id)
    expect(alone.dump.length).toBeGreaterThan(1000)
    expect(shared.dump).toBe(alone.dump)
  })

  it('FR8301: a project below the size where a second load pays, or a patch, starts no helper', () => {
    expect(build({ PROOFMESH_ANALYSIS_WORKERS: '3', PROOFMESH_ANALYSIS_POOL_MIN: '100000' }).out.stderr).not.toContain('analysis helpers started')
  })

  it('FR8302: a helper that dies on its first request gives its chunk back, and the index seals the same snapshot', () => {
    // Only the adapter the index itself drives is asked for the workspace; a process that never was is a helper, and it exits on its first analyze.
    // The adapter that is driven sleeps before each analyze so a helper that has loaded meanwhile is handed a chunk.
    // The wrapper only looks at the chunks: a 'data' listener of its own would start the stream flowing while the adapter is still loading, and the requests that arrive meanwhile would be lost (a slow Linux runner hung here).
    const script = `let driven = false
const emit = process.stdin.emit
process.stdin.emit = function (event, d, ...rest) {
  if (event === 'data') {
    if (d.includes('"method":"workspace"')) driven = true
    if (d.includes('"method":"analyze"')) { if (!driven) process.exit(3); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500) }
  }
  return emit.call(this, event, d, ...rest)
}
await import(${JSON.stringify(typescriptAdapterPath())})
`
    const wrapped = (workers: string) => { const wrapper = path.join(tmpDir(), 'adapter.mjs'); fs.writeFileSync(wrapper, script); return build({ PROOFMESH_ANALYSIS_WORKERS: workers, PROOFMESH_TS_ADAPTER: wrapper, ...SPLIT }) }
    const one = wrapped('1'), died = wrapped('3')
    expect(died.out.stderr).toContain('analysis helper gave its chunk back')
    expect(died.id).toBe(one.id)
    expect(died.dump).toBe(one.dump)
  })

  it('FR8303: every adapter is running by the time the first is asked to load its project', () => {
    const dir = tmpDir()
    const seen = path.join(dir, 'processes.txt'), wrapper = path.join(dir, 'adapter.mjs')
    // The TypeScript adapter records which adapters are running when it is asked to initialize.
    fs.writeFileSync(wrapper, `import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
let held = false
const emit = process.stdin.emit
process.stdin.emit = function (event, d, ...rest) {
  if (event === 'data' && !held && d.includes('"method":"initialize"')) {
    held = true
    fs.writeFileSync(${JSON.stringify(seen)}, execFileSync('ps', ['-A', '-o', 'command=']).toString())
  }
  return emit.call(this, event, d, ...rest)
}
await import(${JSON.stringify(typescriptAdapterPath())})
`)
    expect(build({ PROOFMESH_TS_ADAPTER: wrapper }).out.status).toBe(0)
    expect(fs.readFileSync(seen, 'utf8')).toContain(path.join('adapters', 'syntax', 'dist', 'build.mjs'))
  })
})
