import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { syncWorkspace } from '../src/indexer/coordinator.js'
import { gitInfo, gitInfoAsync } from '../src/indexer/discovery.js'
import { FactCache } from '../src/indexer/fact-cache.js'
import { cloneFile } from '../src/meshstore/delta.js'
import { cli, copyFixture, ROOT, tmpDir } from './helpers.js'

// FR8820 to FR8826 (#625): the host's share of a one-edit index; FR8826 is the entries in policy/traceability.json and the CHANGELOG line.
describe('#625 one-edit index: host stages', () => {
  it('FR8820: the adapters\' workspace is kept per repository as hard links to the evidence objects; a sync rewrites only what changed and removes the rest', () => {
    const data = tmpDir(), dir = path.join(data, 'staging', 'workspace', 'repo_x'), store = new EvidenceStore(data)
    const put = (text: string) => store.put(Buffer.from(text))
    const ino = (p: string) => fs.statSync(path.join(dir, p)).ino
    syncWorkspace(dir, [{ path: 'a.ts', hash: put('a1') }, { path: 'src/b.ts', hash: put('b1') }, { path: 'src/c', hash: put('c1') }], store)
    expect(fs.readFileSync(path.join(dir, 'src/b.ts'), 'utf8')).toBe('b1')
    expect(ino('a.ts')).toBe(fs.statSync(store.objectPath(put('a1'))).ino)
    const kept = ino('src/b.ts')
    // What an adapter left (a restore's output) and a file no longer captured go; a file that became a directory is replaced.
    fs.mkdirSync(path.join(dir, 'obj'))
    fs.writeFileSync(path.join(dir, 'obj', 'project.assets.json'), '{}')
    syncWorkspace(dir, [{ path: 'a.ts', hash: put('a2') }, { path: 'src/b.ts', hash: put('b1') }, { path: 'src/c/d.ts', hash: put('d1') }], store)
    expect(fs.readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe('a2')
    expect(fs.readFileSync(path.join(dir, 'src/c/d.ts'), 'utf8')).toBe('d1')
    expect(ino('src/b.ts')).toBe(kept)
    expect(fs.existsSync(path.join(dir, 'obj', 'project.assets.json'))).toBe(false)
    // And back: a directory that became a file.
    syncWorkspace(dir, [{ path: 'src/c', hash: put('c2') }], store)
    expect(fs.readFileSync(path.join(dir, 'src/c'), 'utf8')).toBe('c2')
    expect(fs.existsSync(path.join(dir, 'a.ts'))).toBe(false)
  })

  it('FR8821: a sealed file is cloned to the same bytes', () => {
    const d = tmpDir(), from = path.join(d, 'a.db'), to = path.join(d, 'b.db')
    fs.writeFileSync(from, Buffer.alloc(3 << 20, 7))
    fs.chmodSync(from, 0o444)
    cloneFile(from, to)
    expect(fs.readFileSync(to).equals(fs.readFileSync(from))).toBe(true)
  })

  it('FR8822: gitInfoAsync answers what gitInfo answers, for a worktree and for a directory that is not one', async () => {
    expect(await gitInfoAsync(ROOT)).toEqual(gitInfo(ROOT))
    const plain = tmpDir()
    expect(await gitInfoAsync(plain)).toEqual(gitInfo(plain))
  })

  it('FR8823: facts read ahead are what get reads, each taken once, up to a budget; an object that fails its hash is not read ahead', async () => {
    const data = tmpDir(), cache = new FactCache(data), store = new EvidenceStore(data)
    const facts = (p: string) => ({ symbols: [], relationships: [], file_result: { path: p, status: 'ok', capabilities: {} } })
    await cache.put('repo', 'typescript', [['k1', facts('a.ts')], ['k2', facts('b.ts')]] as never)
    const [a, b] = ['a.ts', 'b.ts'].map((p) => store.put(Buffer.from(JSON.stringify(facts(p)))))
    const plain = cache.get('k1')
    await cache.preload([a!, b!])
    expect(cache.get('k1')).toEqual(plain)
    expect(cache.get('k1')).toEqual(plain)
    // Reading ahead stops at its budget of fact text: here the first object.
    const bounded = new FactCache(data)
    await bounded.preload([a!, b!], 1)
    expect((bounded as unknown as { preloaded: Map<string, unknown> }).preloaded.size).toBe(1)
    bounded.close()
    // A changed object is neither read ahead nor answered.
    const bad = store.objectPath(b!)
    fs.chmodSync(bad, 0o644)
    fs.writeFileSync(bad, '{"tampered":true}')
    const again = new FactCache(data)
    await again.preload([b!])
    expect(again.get('k2')).toBeUndefined()
    again.close(); cache.close()
  })

  it('FR8824 FR8825: an index starts the adapters the current snapshot used before discovery and uses them; one it does not use is stopped; the host and adapters keep compiled code in the data directory', () => {
    const repo = copyFixture(), d = tmpDir(), log = path.join(d, 'starts.log'), wrapper = path.join(d, 'ts-adapter.mjs')
    const real = createRequire(path.join(ROOT, 'packages', 'proofmesh', 'package.json')).resolve('@proofmesh/adapter-typescript')
    fs.writeFileSync(wrapper, `import fs from 'node:fs'\nfs.appendFileSync(${JSON.stringify(log)}, process.pid + ' ' + (process.env.NODE_COMPILE_CACHE ?? '') + '\\n')\nawait import(${JSON.stringify(new URL(`file://${real}`).href)})\n`)
    const env = { PROOFMESH_TS_ADAPTER: wrapper, PROOFMESH_LOG_LEVEL: 'debug' }
    const early = (stderr: string) => (stderr.match(/"msg":"adapter started before discovery"[^\n]*"adapter":"(\w+)"/g) ?? []).map((l) => /"adapter":"(\w+)"/.exec(l)![1]).sort()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const starts = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split(' '))
    const index = () => { const r = cli(['--data-dir', d, 'index', repo], env); expect(r.status, r.stderr).toBe(0); return r }
    // A first index has no snapshot to say which adapters it needs.
    expect(early(index().stderr)).toEqual([])
    expect(starts()).toHaveLength(1)
    fs.appendFileSync(path.join(repo, 'packages/format/src/currency.ts'), '\nexport const ZERO = 0\n')
    const second = index()
    expect(second.stdout).toMatch(/snapshot snap_\w+ published/)
    expect(early(second.stderr)).toEqual(['build', 'typescript'])
    // The second index used the adapter it started before discovery: one start, not two.
    expect(starts()).toHaveLength(2)
    const third = index()
    expect(third.stdout).toMatch(/snapshot snap_\w+ unchanged/)
    expect(early(third.stderr)).toEqual(['build', 'typescript'])
    // An index that answers unchanged before any adapter is asked stops the one it started, often before it has logged its start; none is left running.
    expect(starts().length).toBeLessThanOrEqual(3)
    for (const [pid] of starts()) expect(() => process.kill(Number(pid), 0)).toThrow()
    const compiled = path.join(d, 'compile-cache')
    expect(starts().every(([, dir]) => dir === compiled)).toBe(true)
    expect(fs.readdirSync(compiled).length).toBeGreaterThan(0)
  })
})
