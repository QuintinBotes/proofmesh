import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, indexedDataDir, tmpDir, tool, withSnapshot } from './helpers.js'
import { check } from '../src/core/schemas.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { resolveCalls } from '../src/observations/calls.js'

const fixture = fixtureRepo('observed-calls')
const sample = (name: string) => path.join(fixture, '..', name)
describe('imported runtime call traces (#242)', () => {
  it('FR2080 FR2084 FR2086 converts every named pair, across scopes, without crossing trace IDs', () => {
    const output = cli(['observe', 'convert', '--from', 'otlp-json', sample('traces.json')])
    expect(output.status, output.stderr).toBe(0)
    const doc = JSON.parse(output.stdout)
    expect(check('observations/0.4.schema.json', doc)).toBeUndefined()
    expect(doc.calls).toEqual([
      { from: 'registry.ts#dispatch', to: 'registry.ts#receipt', count: 1 },
      { from: 'registry.ts#endpoint', to: 'registry.ts#dispatch', count: 1 },
    ])
    expect(output.stderr).toContain('1 unnamed spans, 1 missing parents')
    expect(doc.window).toEqual({ from: '2026-01-01T00:00:00.000Z', to: '2026-01-01T00:00:01.000Z' })
  })

  it('FR2081 resolves shared workspace endpoints, reports ambiguous names and replaces a source and window atomically', async () => {
    const { dataDir, repoId } = await indexedDataDir(fixture)
    const other = tmpDir()
    fs.writeFileSync(path.join(other, 'worker.ts'), 'export class A { run() {} }\nexport class B { run() {} }\nexport function work() {}\n')
    const catalog = Catalog.open(dataDir)
    try {
      const far = catalog.addRepository(other, 'worker')
      await indexRepository(dataDir, far.id)
      const from = 'registry.ts#dispatch',
        to = 'worker::worker.ts#work'
      const repo = catalog.repository(repoId)
      expect(resolveCalls(catalog, repo, [{ from, to, count: 1 }]).failures.get(to)?.reason).toBe('not_indexed')
      catalog.addToWorkspace('shop', [repo.id, far.id], 'fixture')
      const payload = {
        schema_version: '0.4',
        source: 'cross',
        window: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' },
        calls: [
          { from, to, count: 2 },
          { from, to: 'worker::worker.ts#run', count: 1 },
        ],
      }
      const file = path.join(tmpDir(), 'calls.json')
      const load = () => cli(['--data-dir', dataDir, 'observe', 'import', repoId, file])
      fs.writeFileSync(file, JSON.stringify(payload))
      const imported = load()
      expect(imported.stdout).toContain('1 call pairs resolved, 1 ambiguous names')
      expect(resolveCalls(catalog, repo, payload.calls).failures.get('worker::worker.ts#run')?.candidates).toHaveLength(2)
      const answer = () =>
        tool(dataDir, 'get_relationships', { repository_id: far.id, subject_id: { name: 'work', path: 'worker.ts' } }).data.observed_calls
      expect(answer()).toMatchObject([{ direction: 'in', count: 2, from: { repository_id: repoId } }])
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...payload,
          calls: [
            { from, to, count: Number.MAX_SAFE_INTEGER },
            { from, to, count: 1 },
          ],
        }),
      )
      expect(load().status).not.toBe(0)
      expect(answer()).toMatchObject([{ count: 2 }])
      fs.writeFileSync(file, JSON.stringify({ ...payload, calls: [] }))
      expect(load().status).toBe(0)
      expect(answer()).toBeUndefined()
    } finally {
      catalog.close()
    }
  })

  it('FR2081 FR2082 FR2083 FR2085 retains static answers, follows an imported call only on request, and excludes stale hops', async () => {
    const repo = tmpDir()
    fs.cpSync(fixture, repo, { recursive: true })
    const { dataDir, repoId, snapshotId } = await indexedDataDir(repo)
    const id = (name: string) =>
      withSnapshot(dataDir, (db) => (db.prepare('select id from symbol where name=?').get(name) as { id: string }).id)
    const dispatch = id('dispatch'),
      receipt = id('receipt'),
      endpoint = id('endpoint'),
      test = id('testReceive')
    const trace = { source_id: endpoint, target_id: receipt, include_inferred: false }
    const impact = { subject_ids: [receipt], include_inferred: false }
    const rel = { subject_id: dispatch, direction: 'out' }
    const q = (name: string, args: Record<string, unknown>) => {
      const env = tool(dataDir, name, args)
      expect(check(`tools/${name}.data.schema.json`, env.data), JSON.stringify(env.data)).toBeUndefined()
      return env.data
    }
    const before = [q('trace_paths', trace), q('analyze_impact', impact), q('find_tests', impact)]
    const relationships = q('get_relationships', rel)
    const load = () => cli(['--data-dir', dataDir, 'observe', 'import', repoId, sample('observations.json')])
    expect(load().stdout).toContain('3 call pairs resolved')
    expect(load().status).toBe(0)
    const { observed_calls, ...unchanged } = q('get_relationships', rel)
    expect(unchanged).toEqual(relationships)
    expect(observed_calls).toMatchObject([
      { count: 4, source: 'registry-smoke', also_static: false, stale: false, direction: 'out', to: { id: receipt } },
    ])
    expect(q('get_relationships', { subject_id: dispatch, direction: 'in' }).observed_calls).toMatchObject([
      { count: 4, also_static: true, from: { id: endpoint } },
    ])
    expect([q('trace_paths', trace), q('analyze_impact', impact), q('find_tests', impact)]).toEqual(before)
    const traced = q('trace_paths', { ...trace, include_observed: true })
    expect(traced.paths).toMatchObject([{ nodes: [endpoint, dispatch, receipt], runtime: true }])
    expect(Object.values(traced.relationships as object)).toContainEqual(
      expect.objectContaining({ runtime: true, observations: [expect.objectContaining({ count: 4 })] }),
    )
    for (const [toolName, field, target] of [
      ['analyze_impact', 'dependents', endpoint],
      ['find_tests', 'tests', test],
    ] as const) {
      const rows = q(toolName, { ...impact, include_observed: true })[field] as Array<{ id: string; runtime?: boolean; basis?: string }>
      expect(rows.find((r) => r.id === target)).toMatchObject({ runtime: true })
      expect(rows.find((r) => r.id === target)).not.toHaveProperty('basis')
    }
    const key = withSnapshot(
      dataDir,
      (db) => (db.prepare('select stable_key from symbol where id=?').get(dispatch) as { stable_key: string }).stable_key,
    )
    const cat = Catalog.open(dataDir)
    try {
      const known = resolveCalls(cat, cat.repository(repoId), [{ from: key, to: 'missing::registry.ts#receipt', count: 1 }])
      expect([...known.failures]).toEqual([['missing::registry.ts#receipt', { reason: 'not_indexed', candidates: [] }]])
    } finally {
      cat.close()
    }
    fs.appendFileSync(path.join(repo, 'registry.ts'), '\n// changed\n')
    await indexRepository(dataDir, repoId)
    expect(q('get_relationships', { subject_id: id('dispatch') }).observed_calls).toEqual(
      expect.arrayContaining([expect.objectContaining({ stale: true })]),
    )
    expect(
      q('trace_paths', { source_id: id('endpoint'), target_id: id('receipt'), include_inferred: false, include_observed: true }).paths,
    ).toEqual([])
    expect(q('get_relationships', { ...rel, snapshot_id: snapshotId }).observed_calls).toMatchObject([{ stale: false }])
  })
})
