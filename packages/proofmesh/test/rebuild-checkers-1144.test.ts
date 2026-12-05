import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdapterProcess, PROTOCOL_VERSION, typescriptAdapterPath } from '../src/indexer/adapter-host.js'
import type { InitializeRequest } from '../src/core/generated.js'
import { cli, tmpDir } from './helpers.js'

// #1144: a whole rebuild with an outline store parses the files it read blank whole on its second request that holds one, not once per
// request; and an analyze call that times out from silence restarts the adapter once and asks the same batch again, as a crash does.
const FILES: Record<string, string> = {
  'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
  'shapes.ts': 'export interface A { name: string; a: number }\nexport interface B { name: string; b: number }\n',
  ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`m${i}.ts`, [
    `import { A, B } from './shapes'${i ? `\nimport { f${i - 1}, Box${i - 1} } from './m${i - 1}'` : ''}`,
    `export function f${i}(v: A | B): number { const n = v.name.length; return n + ${i ? `f${i - 1}(v)` : '0'} }`,
    `export class Box${i} { items: A[] = []; constructor(seed: A[]) { this.items = seed.slice() } add(v: A): Box${i} { this.items.push(v); return this } }`,
    `export const g${i} = (n: number): number => { const m = n * 2; return m${i ? ` + new Box${i - 1}([]).items.length + f${i - 1}({ name: 'x', a: n })` : ''} }`,
  ].join('\n') + '\n'])),
}
const SOURCES = Object.keys(FILES).filter((p) => p.endsWith('.ts')).sort()
const tree = () => {
  const r = tmpDir('pm-1144-')
  for (const [p, text] of Object.entries(FILES)) fs.writeFileSync(path.join(r, p), text)
  return r
}
const filesOf = (repo: string) => fs.readdirSync(repo).sort().map((p) => ({ path: p, content_hash: createHash('sha256').update(fs.readFileSync(path.join(repo, p))).digest('hex'), language: p.endsWith('.ts') ? 'typescript' : 'json' }))
/** What a process answers to initialize and to analyze of every source, one request per file, with the store directory given or none. */
const load = async (repo: string, store: string | undefined) => {
  const a = new AdapterProcess(typescriptAdapterPath())
  try {
    const init = await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: repo, analysis_mode: 'no_execution', files: filesOf(repo), config: {}, ...(store ? { store_directory: store } : {}) })
    const answers = []
    for (const p of SOURCES) answers.push(await a.analyze([p]))
    return JSON.stringify({ units: init.units, answers })
  } finally { await a.shutdown() }
}
const index = (d: string, repo: string, env: Record<string, string> = {}) => {
  const r = cli(['--data-dir', d, 'index', repo], env)
  expect(r.status, r.stderr).toBe(0)
  return /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]!
}
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#1144 a whole rebuild with a store makes two checkers, and a silent batch is asked again', () => {
  it('FR11300: a process that read files blank and is asked for them one request at a time answers as one without a store', async () => {
    const repo = tree(), store = tmpDir('pm-1144-store-')
    const alone = await load(repo, undefined)
    expect(alone.length).toBeGreaterThan(1000)
    await load(repo, store)
    // The configuration changes by a byte: every file is analysed again, and every one is read blank from the store first.
    fs.appendFileSync(path.join(repo, 'tsconfig.json'), ' ')
    expect(await load(repo, store)).toBe(await load(repo, undefined))
  }, 240_000)

  it('FR11300 FR11302: a whole rebuild after a configuration change, in batches of two files, seals what a clean index seals', () => {
    const repo = tree(), warm = fresh(repo), small = { PROOFMESH_ANALYZE_CHUNK: '2' }
    index(warm, repo, small)
    fs.appendFileSync(path.join(repo, 'tsconfig.json'), ' ')
    const was = index(warm, repo, small), cold = fresh(repo), clean = index(cold, repo)
    expect(was).toBe(clean)
    expect(dump(warm, was)).toBe(dump(cold, clean))
  }, 300_000)

  it('FR11301 FR11302: an analyze call that times out from silence restarts the adapter once and the batch is answered', async () => {
    const init: InitializeRequest = { protocol_version: PROTOCOL_VERSION, workspace: tmpDir('pm-ws-'), analysis_mode: 'no_execution', files: [] }
    const a = new AdapterProcess(path.join(import.meta.dirname, 'fake-adapters', 'silent-once.mjs'), 300)
    try {
      await a.initialize(init)
      await expect(a.analyze(['a.ts'])).resolves.toEqual({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
      expect(a.restarts).toBe(1)
    } finally { await a.shutdown() }
  })
})
