import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { progressReporter } from '../src/cli/progress.js'
import { indexRepository, type Progress } from '../src/indexer/coordinator.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { tmpDir, withSnapshot } from './helpers.js'

describe('A22 FR234 FR273 FR274 C# cold index progress', () => {
  it('counts completed initialization and write work while preserving grouped relationship sites', async () => {
    const repo = tmpDir(), dataDir = tmpDir()
    fs.writeFileSync(path.join(repo, 'A.cs'), 'using Demo;\nclass A { void Run() { B.Ping(); } }\n')
    fs.writeFileSync(path.join(repo, 'B.cs'), 'namespace Demo { class B { public static void Ping() {} } }\n')
    initDataDir(dataDir)
    const catalog = Catalog.open(dataDir)
    const id = catalog.addRepository(repo).id
    catalog.close()

    const progress: Progress[] = []
    const result = await indexRepository(dataDir, id, (p) => progress.push(p))
    expect(result.counts.indexed).toBe(2)
    const init = progress.filter((p) => p.phase === 'initialize' && p.adapter === 'csharp')
    for (const stage of ['loading', 'declarations', 'framework']) {
      const events = init.filter((p) => p.stage === stage)
      expect(events[0]).toMatchObject({ done: 0 })
      const last = events.at(-1)!
      expect(last.total).toBeGreaterThan(0)
      expect(last.done).toBe(last.total)
    }
    const writes = progress.filter((p) => p.phase === 'write')
    for (const stage of ['relationships', 'grouped imports', 'relationship sites', 'search terms', 'database indexes']) {
      const events = writes.filter((p) => p.stage === stage)
      expect(events[0]).toMatchObject({ done: 0 })
      const last = events.at(-1)!
      expect(last.total).toBeGreaterThan(0)
      expect(last.done).toBe(last.total)
    }
    expect(progress.findIndex((p) => p.phase === 'check')).toBeGreaterThan(progress.indexOf(writes.at(-1)!))
    withSnapshot(dataDir, (db) => {
      expect(db.prepare("select site_path, site_byte from assertion where type = 'imports'").all())
        .toEqual([{ site_path: 'A.cs', site_byte: 35 }])
    })
  })

  it('prints the current write stage during a synchronous pass and times the whole phase', () => {
    vi.useFakeTimers({ now: 0 })
    const lines: string[] = []
    const report = progressReporter((line) => lines.push(line))
    try {
      report.update({ phase: 'write', done: 0, total: 25000 })
      report.update({ phase: 'write', stage: 'relationship sites', done: 0, total: 20000 })
      vi.setSystemTime(6000)
      report.update({ phase: 'write', stage: 'relationship sites', done: 10000, total: 20000 })
      expect(lines).toEqual(['[0s] write 0/25000', '[6s] write relationship sites 10000/20000'])
      expect(report.stop()).toEqual([{ phase: 'write', ms: 6000 }])
    } finally {
      report.stop()
      vi.useRealTimers()
    }
  })
})
