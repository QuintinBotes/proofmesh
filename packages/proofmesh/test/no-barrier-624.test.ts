import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Registry } from '../src/indexer/languages.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { tmpDir, withSnapshot } from './helpers.js'

const lanes = path.join(import.meta.dirname, 'fake-adapters', 'lanes.mjs')
// Named typescript, the adapter that gets analysis helpers.
const registry = (log: string) => new Registry([{ id: 'typescript', languages: new Set(['lane']), extensions: { '.lane': 'lane' }, isConfig: () => false, entry: () => lanes, unavailable: () => 'adapter_unavailable:typescript', config: () => ({ log }) }])
const ENV = { PROOFMESH_ANALYSIS_WORKERS: '2', PROOFMESH_ANALYSIS_POOL_MIN: '1', PROOFMESH_INDEX_BATCH: '4', PROOFMESH_ANALYZE_CHUNK: '1' }
afterEach(() => { for (const k of Object.keys(ENV)) delete process.env[k] })

/** Twelve files in three batches of four; the third file of the first batch is slow. */
async function index(workers: string) {
  const repo = tmpDir('pm-lanes-')
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(repo, `f${String(i).padStart(2, '0')}.lane`), `def fn${i}\n${i === 2 ? '// slow\n' : ''}def other${i}\n`)
  const d = tmpDir(), log = path.join(tmpDir('pm-lanes-log-'), 'log')
  initDataDir(d)
  const c = Catalog.open(d)
  c.addRepository(repo)
  c.close()
  Object.assign(process.env, ENV, { PROOFMESH_ANALYSIS_WORKERS: workers })
  await indexRepository(d, repo, undefined, registry(log))
  const events = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => { const [what, pid, paths, at] = l.split(' '); return { what: what!, pid: Number(pid), paths: paths!.split(','), at: Number(at) } })
  const rows = withSnapshot(d, (db) => ({
    symbols: db.prepare('select s.rowid, s.name, f.path from symbol s join file f on f.id = s.file_id order by s.rowid').all() as Array<{ path: string }>,
    evidence: db.prepare('select rowid, start_byte, source_kind from evidence order by rowid').all(),
  }))
  return { events, rows }
}

describe('FR11014 to FR11017: a free adapter process takes the next batch\'s chunk without waiting for the slowest chunk of this one (#624)', () => {
  it('FR11014, FR11016: while one process analyses the slow file of the first batch, the other starts on the second batch, and each process takes one request at a time', async () => {
    const { events } = await index('2')
    const slowEnd = events.find((e) => e.what === 'end' && e.paths.includes('f02.lane'))!
    const early = events.filter((e) => e.what === 'start' && e.pid !== slowEnd.pid && e.paths.some((p) => p >= 'f04.lane') && e.at < slowEnd.at)
    expect(new Set(events.map((e) => e.pid)).size).toBe(2)
    expect(early.length).toBeGreaterThan(0)
    for (const pid of new Set(events.map((e) => e.pid))) events.filter((e) => e.pid === pid).forEach((e, i) => expect(e.what).toBe(i % 2 ? 'end' : 'start'))
  }, 30000)

  it('FR11015: the symbols and evidence are written in the same order as with one process, batch by batch', async () => {
    const two = await index('2'), one = await index('1')
    expect(two.rows).toEqual(one.rows)
    expect(two.rows.symbols.map((s) => s.path)).toEqual(two.rows.symbols.map((s) => s.path).sort())
  }, 30000)
})
