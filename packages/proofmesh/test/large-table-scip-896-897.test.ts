import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain ES module of the benchmark folder
import { REPOS, render, scipIndex, tiersOf, verdict } from '../../../bench/graph-bench/large-table.mjs'
import { tmpDir } from './helpers.js'

const ROOT = path.join(import.meta.dirname, '../../..')
const MACHINE = { cpu: 'c', cores: 18, memory_gb: 48, platform: 'p' }
const row = (over: object) => ({
  name: 'kubernetes', ref: 'abcdef1234567890', language: 'go', want: 'scip', budget_min: 15, outcome: 'finished', cold_s: 300, files: 9, counts: { failed: 0 },
  tiers: { go: { scip: 6, syntax: 3 } }, adapter_peak_mb: {}, process_tree_peak_mb: 700, load: [1, 2, 1], fallbacks: [], failed_files: [], memory: [], contended: false, ...over,
})
const OK = { tool: 'scip-go', version: 'v0.2.9', status: 'ok', gen_s: 1200, bytes: 3 * 2 ** 30, import_s: 90 }

describe('the giant-repository table imports a SCIP index for Go and Rust (#896, #897)', () => {
  it('FR9760: holds kubernetes and rust-analyzer to the scip tier, each with a pinned indexer, a pinned container image and a time cap', () => {
    for (const [n, tool] of [['kubernetes', 'scip-go'], ['rust-analyzer', 'rust-analyzer']] as const) {
      const r = REPOS[n]
      expect(r.want).toBe('scip')
      expect(r.scip.tool).toBe(tool)
      expect(r.scip.image).toMatch(/@sha256:[0-9a-f]{64}$/)
      expect(r.scip.version).toMatch(/^v?\d/)
      expect(r.scip.capMin).toBeGreaterThan(0)
    }
    expect(Object.values(REPOS.kubernetes.scip.assets as Record<string, { sha256: string }>).every((a) => /^[0-9a-f]{64}$/.test(a.sha256))).toBe(true)
  })

  it('FR9761: says met when the SCIP index reached the language, and otherwise names the indexer and why there is none', () => {
    expect(verdict(row({ scip: OK }))).toBe('met')
    expect(verdict(row({ tiers: { Go: { scip: 6 } }, scip: OK }))).toBe('met') // the census spells a language `Go`, the row `go`
    expect(verdict(row({ tiers: { go: { syntax: 9 } }, scip: { tool: 'scip-go', status: 'unavailable', reason: 'docker is not running' } })))
      .toBe('syntax tier, in budget: go at the syntax tier, no SCIP index imported (scip-go unavailable: docker is not running)')
    expect(verdict(row({ tiers: { go: { syntax: 9 } }, scip: { ...OK, status: 'failed', reason: 'exit 2: out of memory' } }))).toContain('scip-go failed: exit 2: out of memory')
    expect(verdict(row({ tiers: { go: { syntax: 9 } }, scip: OK }))).toContain('the SCIP index covered no file')
    expect(verdict(row({ cold_s: 1900, scip: OK }))).toContain('over the 15 min budget')
  })

  it('FR9762: prints the indexer, the time to produce the index (outside the cold time), its size and the import time, or why it is unavailable', () => {
    const text: string = render([row({ scip: OK }), row({ name: 'x', tiers: { go: { syntax: 9 } }, scip: { tool: 'scip-go', status: 'unavailable', reason: 'docker is not running' } })], MACHINE)
    const rows = text.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| repo') && !l.startsWith('| ---'))
    expect(rows[0]).toContain('go scip 6 / syntax 3 (scip-go v0.2.9: index 20.0 min and 3072 MiB, import 1.5 min, in the cold time; producing the index is not)')
    expect(rows[1]).toContain('go syntax 9 (scip-go unavailable: docker is not running)')
  })

  it('FR9767: reads every tier a language is read at from `status --json`, not only the one most of its files have', () => {
    const status = JSON.stringify({ data: { languages: [
      { language: 'Go', tier: 'syntax', tiers: [{ tier: 'syntax', files: 7991 }, { tier: 'scip:scip-go', files: 5391 }] },
      { language: 'Rust', tier: 'scip:rust-analyzer', tiers: [{ tier: 'scip:rust-analyzer', files: 3 }] },
      { language: 'unknown', tier: 'none', tiers: [{ tier: 'none', files: 2 }] }, { language: 'unknown', tier: 'none', tiers: [{ tier: 'none', files: 5 }] }, { language: 'Starlark', tiers: [] },
    ] } })
    expect(tiersOf(status)).toEqual({ Go: { syntax: 7991, scip: 5391 }, Rust: { scip: 3 }, unknown: { none: 7 } })
  })

  it('FR9763: reports an indexer that cannot run as unavailable instead of throwing', () => {
    const was = process.env.PATH
    process.env.PATH = tmpDir()
    try {
      expect(scipIndex(REPOS.kubernetes, tmpDir(), tmpDir())).toEqual({ tool: 'scip-go', status: 'unavailable', reason: 'docker is not running' })
    } finally { process.env.PATH = was }
  })

  it('FR9764: is in the traceability map and the changelog', () => {
    expect(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')).toContain('(#896, #897; FR9760 to FR9764, FR9767)')
    const map = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy/traceability.json'), 'utf8')).items
    for (const n of [9760, 9761, 9762, 9763, 9764, 9767]) expect(map[`FR${n}`]).toBeDefined()
  })
})
