import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdapterProcess, PROTOCOL_VERSION } from '../src/indexer/adapter-host.js'
import { galaxyFor } from '../src/query/galaxy.js'
import { terrainPayload } from '../src/query/terrain-payload.js'
import { cli, copyTrackedFixture, tmpDir } from './helpers.js'

// FR10100 to FR10104 (#624): what a cold index no longer waits for, with the snapshot it seals unchanged.
const repo = copyTrackedFixture('ts-invoicing')
const index = (env: Record<string, string> = {}, args: string[] = []) => {
  const d = path.join(tmpDir('pm-624-'), 'data')
  for (const a of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...a]).status).toBe(0)
  const r = cli(['--data-dir', d, 'index', repo, ...args], env)
  expect(r.status, r.stderr).toBe(0)
  const id = /snapshot (snap_\w+) published/.exec(r.stdout)![1]!
  return { d, id, r }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('FR10100 a reply of many chunks is read as the one line it is', () => {
  it('a 3 MB analyze reply written in 4 KB pieces arrives whole', async () => {
    const a = new AdapterProcess(path.join(import.meta.dirname, 'fake-adapters', 'chunked-reply.mjs'))
    try {
      await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: tmpDir('pm-ws-'), analysis_mode: 'no_execution', files: [] })
      const r = await a.analyze([])
      expect(r.diagnostics).toHaveLength(20000)
      expect(r.diagnostics[19999]!.message).toBe(`note 19999 é ${'x'.repeat(100)}`)
    } finally { await a.shutdown().catch(() => {}) }
  }, 60000)
})

describe('FR10101 the next batch is analysed while the last is finished, and the snapshot is the same', () => {
  it('batches of 3 files and of 1000 seal the same snapshot, with the same normalised dump', () => {
    const small = index({ PROOFMESH_INDEX_BATCH: '3' }), whole = index({ PROOFMESH_INDEX_BATCH: '1000' })
    expect(small.id).toBe(whole.id)
    expect(dump(small.d, small.id)).toBe(dump(whole.d, whole.id))
  }, 240000)
})

describe('FR10102 FR10103 a whole build leaves the Observatory layout to serve or the first view, and it is the same layout', () => {
  it('index prints no terrain line and no terrain stage and writes no layout; a view builds one, the same bytes every time', async () => {
    const one = index({}, ['--timings']), two = index()
    expect(one.r.stderr).not.toContain('terrain')
    expect(one.r.stdout).not.toMatch(/^ {2}terrain /m)
    expect(fs.readdirSync(path.join(one.d, 'cache')).filter((f) => /^(galaxy|terrain)-/.test(f))).toEqual([])
    const bytes = async (x: { d: string }) => terrainPayload(x.d, galaxyFor(x.d).gz)
    const a = await bytes(one), b = await bytes(two)
    expect(a.equals(b)).toBe(true)
    expect(fs.readdirSync(path.join(one.d, 'cache')).filter((f) => f.startsWith('terrain-'))).toHaveLength(1)
  }, 240000)
})
