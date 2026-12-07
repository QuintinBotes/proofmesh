import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { progressReporter, stageTimer } from '../src/cli/progress.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Registry } from '../src/indexer/languages.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { cli, copyFixture, tmpDir } from './helpers.js'

// FR3300 to FR3304 (#624): `proofmesh index --timings` says where an index spent its time.
describe('#624 index --timings: a per-stage breakdown of a cold index', () => {
  it('FR3300: stageTimer names each phase, adapter and stage once, in the order they first ran, and adds a stage that comes back', () => {
    const timer = stageTimer()
    const wait = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* a measured pause */ } }
    timer.update({ phase: 'discover', done: 0, total: 0 })
    wait(10)
    timer.update({ phase: 'write', stage: 'relationships', done: 0, total: 1 })
    timer.update({ phase: 'write', stage: 'relationships', done: 1, total: 1 })
    wait(10)
    timer.update({ phase: 'analyze', adapter: 'typescript', done: 0, total: 4 })
    wait(10)
    timer.update({ phase: 'write', stage: 'relationships', done: 0, total: 1 })
    wait(10)
    const stages = timer.stop()
    expect(stages.map((s) => s.stage)).toEqual(['discover', 'write: relationships', 'analyze typescript'])
    expect(stages.every((s) => s.ms >= 9)).toBe(true)
    expect(stages[1]!.ms).toBeGreaterThanOrEqual(19)
  })

  it('FR3301 FR3302 FR3303 FR3304: prints every stage in milliseconds with their total, and the stages the adapter timed itself, only when asked', () => {
    const repo = copyFixture(), plainDir = tmpDir(), d = tmpDir()
    for (const dir of [plainDir, d]) for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', dir, ...args]).status).toBe(0)
    const plain = cli(['--data-dir', plainDir, 'index', repo])
    expect(plain.status).toBe(0)
    expect(plain.stdout).not.toContain('timings in milliseconds')

    // A cold data directory: an index that finds a snapshot already current answers before any adapter starts.
    const timed = cli(['--data-dir', d, 'index', repo, '--timings'])
    expect(timed.status).toBe(0)
    const block = (timed.stdout.split('timings in milliseconds\n')[1] ?? '').split(/\nadapter |\nphases /)[0]!
    const stages = Object.fromEntries(block.split('\n').map((l) => l.trim().split(/ (\d+)$/)).filter((p) => p.length > 1).map(([name, ms]) => [name!, Number(ms)]))
    for (const name of ['discover', 'capture', 'prepare', 'initialize typescript', 'analyze typescript', 'write: relationships', 'check: validate', 'check: analyze', 'seal: publish']) expect(stages, name).toHaveProperty(name)
    expect(stages).not.toHaveProperty('terrain')
    const total = stages.total!
    expect(total).toBeGreaterThan(0)
    expect(Object.entries(stages).filter(([name]) => name !== 'total').reduce((n, [, ms]) => n + ms, 0)).toBe(total)
    // The snapshot id is a hash of what was indexed: the flag changes nothing that is sealed.
    const snapshot = (out: string) => /snapshot (snap_\w+) published/.exec(out)?.[1]
    expect(snapshot(timed.stdout)).toBeDefined()
    expect(snapshot(timed.stdout)).toBe(snapshot(plain.stdout))
    const adapter = timed.stdout.split('adapter typescript phases in milliseconds, within the stages above\n')[1]!.split('\n')
    expect(adapter.map((l) => l.trim().split(' ').slice(0, -1).join(' '))).toEqual(expect.arrayContaining(['create programs', 'declarations', 'analyze']))
  })
})

// FR11600 to FR11602 (#625): every adapter loads its project at once, and the stage that waits names the adapter it waits on.
describe('#625 index --timings: an initialize wait is charged to the adapter that takes it', () => {
  it('FR11600 FR11601: a slow adapter listed first is charged its own load, not the adapter that announced its initialize last, and the host work around analysis has stages of its own', async () => {
    const fake = (f: string) => path.join(import.meta.dirname, 'fake-adapters', f)
    const registry = new Registry([
      { id: 'slowinit', languages: new Set(['slowlang']), extensions: { '.slow': 'slowlang' }, isConfig: () => false, entry: () => fake('slow-init.mjs'), unavailable: () => 'adapter_unavailable:slowinit' },
      { id: 'stagedinit', languages: new Set(['stagedlang']), extensions: { '.staged': 'stagedlang' }, isConfig: () => false, entry: () => fake('staged-init.mjs'), unavailable: () => 'adapter_unavailable:stagedinit' },
      { id: 'linelang', languages: new Set(['linelang']), extensions: { '.fake': 'linelang' }, isConfig: () => false, entry: () => fake('linelang.mjs'), unavailable: () => 'adapter_unavailable:linelang' },
    ])
    const repo = tmpDir('pm-timings-'), d = tmpDir()
    fs.writeFileSync(path.join(repo, 'a.slow'), 'x\n')
    fs.writeFileSync(path.join(repo, 'b.staged'), 'x\n')
    fs.writeFileSync(path.join(repo, 'c.fake'), 'def f\n')
    initDataDir(d)
    const c = Catalog.open(d)
    c.addRepository(repo)
    c.close()
    const timer = stageTimer()
    expect((await indexRepository(d, repo, timer.update, registry)).status).toBe('published')
    const stages = Object.fromEntries(timer.stop().map((s) => [s.stage, s.ms]))
    // The slow adapter answers its initialize after 2000 ms (part of it can pass before the host waits, since adapters start early), the others at once; the staged one says it is loading while the host waits on the slow one.
    expect(stages['initialize slowinit']).toBeGreaterThanOrEqual(1000)
    expect(stages['initialize linelang']).toBeLessThan(400)
    expect(stages['initialize stagedinit: loading'] ?? 0).toBeLessThan(400)
    expect(stages).toHaveProperty('prepare: snapshot plan')
    expect(stages).toHaveProperty('analyze: tree check')
  })

  it('FR11601: the progress lines print a phase that comes back once, and the phases line adds it up', () => {
    const lines: string[] = []
    const reporter = progressReporter((l) => lines.push(l.replace(/^\[\d+s\] /, '')), 60000)
    for (const adapter of ['typescript', 'syntax', 'typescript', 'syntax']) reporter.update({ phase: 'initialize', adapter, done: 0, total: 1 })
    reporter.update({ phase: 'analyze', adapter: 'typescript', done: 0, total: 1 })
    expect(lines).toEqual(['initialize typescript 0/1', 'initialize syntax 0/1', 'analyze typescript 0/1'])
    expect(reporter.stop().map((p) => p.phase)).toEqual(['initialize typescript', 'initialize syntax', 'analyze typescript'])
  })
})
