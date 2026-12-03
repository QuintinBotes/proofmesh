import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compileCacheDir } from '../src/core/paths.js'
import { cli, copyFixture, tmpDir } from './helpers.js'

// FR9090 to FR9094 (#848): V8's compile cache is in the user's cache directory, not the data directory; FR9094 is the entries in policy/traceability.json and the CHANGELOG line.
// Every case points HOME, XDG_CACHE_HOME or PROOFMESH_COMPILE_CACHE at a temp directory, so none writes into the real user cache.
const KEYS = ['HOME', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'PROOFMESH_COMPILE_CACHE'] as const
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } })

describe('#848 compile cache directory', () => {
  it('FR9090: without an override the cache is under the user\'s cache directory, named by the Node and Proofmesh versions', () => {
    const home = tmpDir(), xdg = tmpDir()
    delete process.env.PROOFMESH_COMPILE_CACHE
    Object.assign(process.env, { HOME: home, XDG_CACHE_HOME: xdg, LOCALAPPDATA: xdg })
    const name = `compile-cache-${process.version}-9.9.9`
    const expected = process.platform === 'win32' ? path.join(xdg, 'proofmesh', name)
      : process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'proofmesh', name)
      : path.join(xdg, 'proofmesh', name)
    expect(compileCacheDir('9.9.9')).toBe(expected)
    expect(fs.statSync(expected).isDirectory()).toBe(true)
    // Another Proofmesh version gets its own directory.
    expect(compileCacheDir('9.9.10')).not.toBe(expected)
  })

  it('FR9091: PROOFMESH_COMPILE_CACHE names the directory; empty or off keeps none', () => {
    const dir = path.join(tmpDir(), 'chosen')
    process.env.PROOFMESH_COMPILE_CACHE = dir
    expect(compileCacheDir('1.0.0')).toBe(dir)
    for (const off of ['', 'off', 'OFF']) { process.env.PROOFMESH_COMPILE_CACHE = off; expect(compileCacheDir('1.0.0')).toBeUndefined() }
  })

  it('FR9092: a directory that cannot be created means no cache, and an index still succeeds without a message', () => {
    const blocker = path.join(tmpDir(), 'file')
    fs.writeFileSync(blocker, 'x')
    process.env.PROOFMESH_COMPILE_CACHE = path.join(blocker, 'cache')
    expect(compileCacheDir('1.0.0')).toBeUndefined()
    const repo = copyFixture(), d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_COMPILE_CACHE: path.join(blocker, 'cache') })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toMatch(/compile.cache/i)
  })

  it('FR9093: an index fills the compile cache directory and leaves none in the data directory, with the cache on or off', () => {
    const repo = copyFixture(), cache = path.join(tmpDir(), 'cache')
    for (const setting of [cache, 'off']) {
      const d = tmpDir()
      for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
      const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_COMPILE_CACHE: setting })
      expect(r.status, r.stderr).toBe(0)
      expect(fs.existsSync(path.join(d, 'compile-cache'))).toBe(false)
    }
    expect(fs.readdirSync(cache).length).toBeGreaterThan(0)
  })
})
