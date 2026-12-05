import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AnalyzeResponse } from '../src/core/generated.js'
import { hostNodeArgs } from '../src/cli/host-heap.js'
import { EvidenceStore } from '../src/evidence/store.js'
import { writeJournal } from '../src/indexer/coordinator.js'
import { AdapterProcess, PROTOCOL_VERSION, typescriptAdapterPath } from '../src/indexer/adapter-host.js'
import { ADAPTER_GC_FLAGS, NODE_GC_FLAGS } from '../src/indexer/memory.js'
import { createStagingStore, deferIndexes, restoreIndexes } from '../src/meshstore/snapshot.js'
import { cli, indexedRepo, tmpDir, withSnapshot } from './helpers.js'

// #32: a cold build in less memory and time, with the same facts. Each check counts flags, fsyncs, pages or facts, never a wall clock.
afterEach(() => vi.restoreAllMocks())

const execArgvAdapter = path.join(import.meta.dirname, 'fake-adapters', 'exec-argv.mjs')

describe('FR1240 every Node process of an index starts under GC flags that keep its resident set near its live data', () => {
  it('FR1240 scenario 1: a JavaScript adapter starts with the GC flags, then its budget, so a heap flag of its own would come last', async () => {
    const a = new AdapterProcess(execArgvAdapter, 60000, 3000, 'argv', undefined, 512)
    try {
      const init = await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: tmpDir('pm-ws-'), analysis_mode: 'no_execution', files: [], config: {} })
      expect(JSON.parse(init.adapter.toolchain.exec_argv!)).toEqual([...ADAPTER_GC_FLAGS, '--max-old-space-size=512'])
    } finally { await a.shutdown() }
  })
  it('FR1240 scenario 2: the index host starts with the GC flags, then the heap the rule chose, then the flags the person gave', () => {
    expect(hostNodeArgs(2048)).toEqual([...NODE_GC_FLAGS, '--max-old-space-size=2048', ...process.execArgv])
    expect(NODE_GC_FLAGS).toEqual(['--max-semi-space-size=4', '--heap-growing-percent=25'])
  })
  it('FR1240 scenario 3: `proofmesh index` runs its host with the GC flags ahead of the heap limit, as the adapter it starts sees it', () => {
    const repo = tmpDir('pm-repo-'), d = tmpDir()
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1\n')
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_TS_ADAPTER: execArgvAdapter, PROOFMESH_HOST_MEMORY_MB: '3000' })
    expect(r.status, r.stderr).toBe(0)
    const adapters = withSnapshot(d, (db) => JSON.parse((db.prepare("select value from meta where key = 'adapters'").get() as { value: string }).value) as Array<{ id: string; toolchain: Record<string, string> }>)
    expect(adapters.find((a) => a.id === 'typescript')!.toolchain.parent).toContain(`${NODE_GC_FLAGS.join(' ')} --max-old-space-size=3000 `)
  }, 120000)
})

describe('FR11280, FR11281: a JavaScript adapter runs with a 16 MB semi-space, the index host with 4 MB (#624)', () => {
  it('FR11280 scenario 1: the adapter process starts with --max-semi-space-size=16 and the growing factor; the host keeps its own flags', async () => {
    const a = new AdapterProcess(execArgvAdapter, 60000, 3000, 'argv', undefined, 512)
    try {
      const init = await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: tmpDir('pm-ws-'), analysis_mode: 'no_execution', files: [], config: {} })
      expect(JSON.parse(init.adapter.toolchain.exec_argv!)).toEqual(['--max-semi-space-size=16', '--heap-growing-percent=25', '--max-old-space-size=512'])
    } finally { await a.shutdown() }
    expect(hostNodeArgs(2048).slice(0, 2)).toEqual(['--max-semi-space-size=4', '--heap-growing-percent=25'])
  })
})

describe('FR1241 capture makes its objects durable off the main thread, before the snapshot that cites them is sealed', () => {
  it('FR1241 scenario 1: a deferred put fsyncs nothing; flush fsyncs each object put since the last flush once, an object already stored included, which is not written again', async () => {
    const store = new EvidenceStore(tmpDir())
    const syncs = vi.spyOn(fs, 'fsyncSync'), opens = vi.spyOn(fs.promises, 'open'), writes = vi.spyOn(fs, 'writeSync')
    const hashes = ['a', 'b', 'c'].map((t) => store.put(Buffer.from(t), 'later'))
    store.put(Buffer.from('a'), 'later')
    expect(syncs).not.toHaveBeenCalled()
    expect(writes).toHaveBeenCalledTimes(3)
    await store.flush()
    expect(opens.mock.calls.map((c) => c[0])).toEqual([...hashes, hashes[0]!].map((h) => store.objectPath(h)))
    await store.flush()
    expect(opens).toHaveBeenCalledTimes(4)
    expect(store.read(hashes[1]!)!.toString()).toBe('b')
  })
  it('FR1241 scenario 2: an index makes as many synchronous fsyncs for 40 files as for 2 (the sealed file and its directory), after every captured object is fsynced', async () => {
    const probe = path.join(tmpDir(), 'probe')
    fs.writeFileSync(probe, '')
    const handle = await fs.promises.open(probe, 'r'), proto = Object.getPrototypeOf(handle) as { sync: () => Promise<void> }
    await handle.close()
    const counts: number[] = []
    for (const n of [2, 40]) {
      const events: string[] = []
      const realSync = proto.sync, realFsync = fs.fsyncSync
      vi.spyOn(proto, 'sync').mockImplementation(async function (this: unknown) { await realSync.call(this); events.push('object') })
      vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => { events.push('seal'); realFsync(fd) })
      const files = Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}.py`, `def f${i}():\n    return ${i}\n`]))
      const { dataDir } = await indexedRepo(files)
      vi.restoreAllMocks()
      // Each file contributes both its captured source and a portable adapter response.
      expect(events.filter((e) => e === 'object')).toHaveLength(2 * n)
      expect(events.indexOf('seal')).toBeGreaterThan(events.lastIndexOf('object'))
      counts.push(events.filter((e) => e === 'seal').length)
      expect(withSnapshot(dataDir, (db) => (db.prepare("select count(*) n from file where disposition = 'indexed'").get() as { n: number }).n)).toBe(n)
    }
    expect(counts).toEqual([2, 2])
  }, 120000)
})

describe('FR1242 the TypeScript adapter keeps a byte map only for a file with non-ASCII text, and every range stays on the bytes as stored', () => {
  it('FR1242 scenario 1: ASCII text with and without a byte order mark, and text with a character outside the BMP, give the declarations their bytes', async () => {
    const files = {
      'plain.ts': 'export function one() { return 1 }\nexport class Two {}\n',
      'marked.ts': '\uFEFFexport function three() { return 3 }\nexport const four = 4\n',
      'wide.ts': "export const face = '\u{1F600}'\nexport function five() { return 'é' }\n",
    }
    const { repo, dataDir } = await indexedRepo(files)
    const slices = withSnapshot(dataDir, (db) => (db.prepare("select f.path, s.qualified_name as name, s.start_byte as start, s.end_byte as end from symbol s join file f on f.id = s.file_id where s.kind <> 'module' order by f.path, s.start_byte").all() as Array<{ path: string; name: string; start: number; end: number }>)
      .map((s) => [s.name, fs.readFileSync(path.join(repo, s.path)).subarray(s.start, s.end).toString('utf8')]))
    expect(slices).toEqual([
      ['marked:three', 'export function three() { return 3 }'],
      ['marked:four', 'export const four = 4'],
      ['plain:one', 'export function one() { return 1 }'],
      ['plain:Two', 'export class Two {}'],
      ['wide:face', "export const face = '\u{1F600}'"],
      ['wide:five', "export function five() { return 'é' }"],
    ])
  }, 120000)
})

describe('FR1243 the TypeScript adapter writes a reply as one line, a part at a time, from each file\'s facts made into text as the file is read', () => {
  it('FR1243 scenario 1: a reply of more than a megabyte arrives whole, with every symbol and call of the file', async () => {
    const n = 3000, ws = tmpDir('pm-ws-')
    fs.writeFileSync(path.join(ws, 'chain.ts'), Array.from({ length: n }, (_, i) => `export function f${i}(): number { return ${i ? `f${i - 1}() + 1` : '0'} }\n`).join(''))
    const a = new AdapterProcess(typescriptAdapterPath())
    try {
      await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: ws, analysis_mode: 'no_execution', files: [{ path: 'chain.ts', content_hash: 'x', language: 'typescript' }], config: {} })
      const r = await a.analyze(['chain.ts'])
      expect(Buffer.byteLength(JSON.stringify(r))).toBeGreaterThan(1 << 20)
      expect(r.symbols.filter((s) => s.kind === 'function')).toHaveLength(n)
      expect(r.relationships.filter((x) => x.type === 'calls' && x.resolution === 'resolved')).toHaveLength(n - 1)
      expect(r.file_results).toEqual([expect.objectContaining({ path: 'chain.ts', status: 'ok' })])
    } finally { await a.shutdown() }
  }, 120000)
})

describe('FR1244 a staging snapshot keeps a page cache large enough for its indexes', () => {
  it('FR1244 scenario 1: the staging store holds up to 64 MB of pages, which changes no byte of the file', () => {
    const db = createStagingStore(path.join(tmpDir(), 'staging', 'snapshot.db'))
    try { expect(db.pragma('cache_size', { simple: true })).toBe(-65536) } finally { db.close() }
  })
})

describe('FR1245 a snapshot is written without its secondary indexes and sealed with all of them', () => {
  it('FR1245 scenario 1: a new staging store is dropped of every index but symbol_by_file, and the sealed snapshot has the format\'s every index', async () => {
    const names = (db: Database.Database) => (db.prepare("select name from sqlite_master where type = 'index' and sql is not null order by name").all() as Array<{ name: string }>).map((r) => r.name)
    const staging = createStagingStore(path.join(tmpDir(), 'staging', 'snapshot.db'))
    const all = names(staging)
    deferIndexes(staging)
    const kept = names(staging)
    restoreIndexes(staging)
    try { expect(names(staging)).toEqual(all) } finally { staging.close() }
    expect(kept).toContain('symbol_by_file')
    expect(kept).not.toContain('assertion_by_target_site')
    expect(kept.length).toBeLessThan(all.length)
    const { dataDir } = await indexedRepo({ 'a.ts': 'export function a() { return 1 }\n', 'b.ts': "import { a } from './a'\nexport const b = a()\n" })
    expect(withSnapshot(dataDir, names)).toEqual(all)
    expect(withSnapshot(dataDir, (db) => db.pragma('quick_check', { simple: true }))).toBe('ok')
  }, 120000)
})

describe('FR1248 a batch is asked of the adapter in parts and written whole, its journal a part at a time', () => {
  it('FR1248 scenario 1: a batch of 7 files is asked of the adapter 3, 3 and 1 files at a time, and every file is indexed', () => {
    const repo = tmpDir('pm-repo-'), d = tmpDir(), home = tmpDir('pm-home-')
    for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(repo, `a${i}.ts`), `export const a${i} = ${i}\n`)
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_TS_ADAPTER: path.join(import.meta.dirname, 'fake-adapters', 'analyze-sizes.mjs'), PROOFMESH_ANALYZE_CHUNK: '3', HOME: home })
    expect(r.status, r.stderr).toBe(0)
    expect(fs.readFileSync(path.join(home, 'sizes.log'), 'utf8').trim().split('\n')).toEqual(['3', '3', '1'])
    expect(withSnapshot(d, (db) => (db.prepare("select count(*) n from file where disposition = 'indexed'").get() as { n: number }).n)).toBe(7)
  }, 120000)
  it('FR1248 scenario 2: a journal is the bytes of the response as JSON, whatever the size of its parts', () => {
    const big = Array.from({ length: 3000 }, (_, i) => ({ i, text: 'x'.repeat(500), nested: { a: [i, null], b: 'é' } }))
    const raw = { symbols: big, relationships: [], file_results: [{ path: 'a.ts' }], diagnostics: [] } as unknown as AnalyzeResponse
    const file = path.join(tmpDir(), 'batch.json')
    writeJournal(file, raw)
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(raw))
  })
})
