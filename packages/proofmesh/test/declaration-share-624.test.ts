import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdapterProcess, PROTOCOL_VERSION, typescriptAdapterPath } from '../src/indexer/adapter-host.js'
import { cli, tmpDir } from './helpers.js'

// #624: the TypeScript processes that load a project at once share out its declaration pass, each replaying the others' shares (FR11070 to FR11072).
const FILES: Record<string, string> = {
  'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
  // Union members print in the order the checker made their types: x.ts makes B first, unless the process that prints y.ts never read x.ts (#873).
  'shapes.ts': 'export interface A { name: string; a: number }\nexport interface B { name: string; b: number }\n',
  'x.ts': "import { B } from './shapes'\nexport function fx(): B { return { name: 'b', b: 1 } }\n",
  'y.ts': "import { A, B } from './shapes'\nexport function fy(v: A | B) { return v.name }\nexport const pick = (v: A | B) => (v.name ? v : undefined)\n",
  'z.ts': "import { fx } from './x'\nimport { fy } from './y'\nexport class Z { run() { return fy(fx()) } }\n",
  'w.ts': "import { Z } from './z'\nexport const w = () => new Z().run()\n",
}
const SOURCES = Object.keys(FILES).filter((p) => p.endsWith('.ts')).sort()
const repo = (() => {
  const r = tmpDir('pm-share-')
  for (const [p, text] of Object.entries(FILES)) fs.writeFileSync(path.join(r, p), text)
  return r
})()
const files = Object.keys(FILES).map((p) => ({ path: p, content_hash: createHash('sha256').update(FILES[p]!).digest('hex'), language: p.endsWith('.ts') ? 'typescript' : 'json' }))

/** Loads the project in processes started at once, each with the config given, and returns what each answers to initialize and to analyze. */
const load = async (configs: Array<Record<string, unknown>>) => {
  const procs = configs.map(() => new AdapterProcess(typescriptAdapterPath()))
  try {
    return await Promise.all(procs.map(async (a, i) => {
      const init = await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: repo, analysis_mode: 'no_execution', files, config: configs[i]! })
      return JSON.stringify({ units: init.units, analysis: await a.analyze(SOURCES) })
    }))
  } finally { await Promise.all(procs.map((a) => a.shutdown())) }
}
const keys = (file: string) => fs.readFileSync(file, 'utf8').split('\n').map((l) => l.slice(0, l.indexOf('\t')))

describe('#624 the TypeScript declaration pass shared between processes', () => {
  it('FR11070: each process works out every n-th file\'s declarations, leaves them for the others, and every process answers as one alone does', async () => {
    const directory = tmpDir('pm-shares-')
    const [alone] = await load([{}])
    const shared = await load([0, 1].map((part) => ({ declaration_share: { directory, part, parts: 2 } })))
    expect(alone!.length).toBeGreaterThan(1000)
    expect(shared).toEqual([alone, alone])
    expect(fs.readdirSync(directory).sort()).toEqual(['0', '1'])
    const [first, second] = [keys(path.join(directory, '0')), keys(path.join(directory, '1'))]
    // In path order, the files alternate between the shares, and no file is in both.
    expect([first.length, second.length]).toEqual([Math.ceil(SOURCES.length / 2), Math.floor(SOURCES.length / 2)])
    expect(new Set([...first, ...second]).size).toBe(SOURCES.length)
  }, 120_000)

  it('FR11071: a process whose other shares do not come works out their files itself, and answers the same', async () => {
    const directory = tmpDir('pm-shares-')
    const [alone] = await load([{}])
    expect(await load([{ declaration_share: { directory, part: 0, parts: 3 } }])).toEqual([alone])
    expect(fs.readdirSync(directory)).toEqual(['0'])
  }, 120_000)

  it('FR11072: a first index with helpers shares the pass, seals the snapshot one process does, and removes the shares', () => {
    const build = (workers: string) => {
      const d = tmpDir()
      for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
      const r = cli(['--data-dir', d, 'index', repo, '--timings'], { PROOFMESH_ANALYSIS_WORKERS: workers, PROOFMESH_ANALYSIS_POOL_MIN: '1', PROOFMESH_ANALYZE_CHUNK: '2' })
      expect(r.status, r.stderr).toBe(0)
      const id = /snapshot (snap_\w+) published/.exec(r.stdout)![1]!
      return { d, out: r.stdout, id, dump: cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]).stdout }
    }
    const one = build('1'), two = build('2')
    expect(one.out).not.toContain('declaration share')
    expect(two.out).toContain('declaration share')
    expect(two.id).toBe(one.id)
    expect(two.dump).toBe(one.dump)
    expect(fs.readdirSync(path.join(two.d, 'staging')).filter((f) => f.startsWith('share-'))).toEqual([])
  }, 180_000)
})
