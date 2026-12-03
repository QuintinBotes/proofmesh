import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain ES module of the benchmark folder
import { REPOS, parseIndex, render, tiersOf, verdict } from '../../../bench/graph-bench/large-table.mjs'
import { tmpDir } from './helpers.js'

const DIR = path.join(import.meta.dirname, '../../../bench/graph-bench')
const INDEX = `discovered 120, indexed 100, excluded 15, unsupported 5, failed 2
failed src/a.ts: adapter_failed
adapter typescript could not analyse 3 files, so the syntax tier read them: timeout
adapter peak memory typescript 3.5 GiB, csharp 812 MiB
`
const TIME = '       12.34 real        90.00 user         5.00 sys\n  4294967296  maximum resident set size\n'
const STATUS = `languages 3
  typescript .ts: 60 files, tier typescript, weakest calls=resolved
  typescript .tsx: 10 files, tier syntax, weakest calls=syntax
  go: 30 files, tier scip:scip-go, weakest calls=resolved
  rust: 5 files, tier syntax, weakest calls=syntax
`

describe('the giant-repository table (#628)', () => {
  it('FR8850: names the four repositories, each pinned and held to a tier and a budget', () => {
    expect(Object.keys(REPOS)).toEqual(['vscode', 'roslyn', 'kubernetes', 'rust-analyzer'])
    for (const r of Object.values(REPOS) as Array<{ ref: string, budgetMin: number, want: string }>) expect(r.ref && r.budgetMin > 0 && ['precise', 'syntax', 'scip'].includes(r.want)).toBeTruthy()
  })

  it('FR8851: reads cold figures from the index output: counts, failures, fallbacks, adapter peaks and the process tree peak', () => {
    const p = parseIndex(INDEX, TIME)
    expect(p.counts).toEqual({ discovered: 120, indexed: 100, excluded: 15, unsupported: 5, failed: 2 })
    expect(p.adapter_peak_mb).toEqual({ typescript: 3584, csharp: 812 })
    expect(p.process_tree_peak_mb).toBe(4096)
    expect(p.fallbacks).toEqual(['typescript 3 files: timeout'])
    expect(p.failed_files).toEqual(['src/a.ts: adapter_failed'])
  })

  it('FR8852: reads the tier of each language from the census as precise, scip or syntax file counts', () => {
    expect(tiersOf(STATUS)).toEqual({ typescript: { precise: 60, syntax: 10 }, go: { scip: 30 }, rust: { syntax: 5 } })
  })

  it('FR8853: says met only for the required tier inside the budget with no file failed, and otherwise why not', () => {
    const base = { outcome: 'finished', language: 'typescript', want: 'precise', budget_min: 30, cold_s: 600, counts: { failed: 0 }, tiers: { typescript: { precise: 70 } } }
    expect(verdict(base)).toBe('met')
    expect(verdict({ ...base, cold_s: 1900 })).toContain('over the 30 min budget')
    expect(verdict({ ...base, tiers: { typescript: { precise: 60, syntax: 10 } } })).toContain('10 of 70 typescript files at the syntax tier')
    expect(verdict({ ...base, counts: { failed: 4 } })).toContain('4 files failed')
    // The census names C# `C#`: a roslyn row reads it, and a language missing from the census never passes (FR9768).
    expect(verdict({ ...base, language: 'csharp', tiers: { 'C#': { precise: 5, syntax: 5 } } })).toContain('5 of 10 csharp files at the syntax tier')
    expect(verdict({ ...base, tiers: {} })).toContain('no typescript files in the census')
    expect(verdict({ ...base, outcome: 'still indexing after 60 min, stopped' })).toBe('missed: still indexing after 60 min, stopped')
    const go = { ...base, language: 'go', want: 'syntax', tiers: { go: { syntax: 9 } } }
    expect(verdict(go)).toBe('syntax tier, in budget: go at the syntax tier, no SCIP index imported')
    expect(verdict({ ...go, tiers: { go: { scip: 9 } } })).toBe('met')
  })

  it('FR8854: renders one row per repository with its load, marking a contended run and a run that did not finish', () => {
    const base = { ref: 'abcdef1234567890', language: 'go', want: 'syntax', budget_min: 15, tiers: { go: { syntax: 9 } }, files: 9, counts: { failed: 0 }, adapter_peak_mb: {}, process_tree_peak_mb: 700, load: [61.4, 70, 66], fallbacks: [], failed_files: [], memory: [] }
    const text: string = render([{ ...base, name: 'kubernetes', outcome: 'finished', cold_s: 300, contended: true }, { ...base, name: 'x', outcome: 'still indexing after 30 min, stopped', cold_s: null, contended: false }], { cpu: 'c', cores: 18, memory_gb: 48, platform: 'p' })
    const rows = text.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| repo') && !l.startsWith('| ---'))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('| 5.0 min | 700 (adapters none) | go syntax 9 | 0 files failed | 15 min, syntax | 61/70/66 CONTENDED |')
    expect(rows[1]).toContain('did not finish')
    expect(rows[1]).not.toContain('CONTENDED')
  })

  it('FR8855: `run-large.sh table` waits for the shared benchmark lock and names its holder, and takes no repository it does not know', async () => {
    const lock = path.join(tmpDir(), 'lock')
    const env = { ...process.env, PROOFMESH_BENCH_LOCK: lock, PROOFMESH_BENCH_LOCK_WAIT: '1' }
    const hold = 'import sys,time; sys.path.insert(0, sys.argv[1])\nfrom bench_lock import bench_lock\nwith bench_lock():\n print("held", flush=True); time.sleep(60)'
    const holder = spawn('python3', ['-B', '-c', hold, DIR], { env, stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise((r) => holder.stdout!.once('data', r))
    try {
      const waited = spawnSync('sh', [path.join(DIR, 'run-large.sh'), 'table', 'kubernetes'], { env, encoding: 'utf8' })
      expect(waited.status).not.toBe(0)
      expect(waited.stderr).toContain(`pid ${holder.pid}`)
    } finally { holder.kill() }
    const free = { ...env, PROOFMESH_BENCH_LOCK: path.join(tmpDir(), 'free') }
    const unknown = spawnSync('sh', [path.join(DIR, 'run-large.sh'), 'table', 'nosuch'], { env: free, encoding: 'utf8' })
    expect(unknown.status).toBe(2)
    expect(unknown.stderr).toContain('unknown repository nosuch')
  }, 30_000)

  it('FR8856: is in the traceability map and the changelog', () => {
    const root = path.join(DIR, '../..')
    expect(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')).toContain('(#628; FR8850 to FR8856)')
    const map = JSON.parse(fs.readFileSync(path.join(root, 'policy/traceability.json'), 'utf8')).items
    for (let n = 8850; n <= 8856; n++) expect(map[`FR${n}`]).toBeDefined()
  })
})
