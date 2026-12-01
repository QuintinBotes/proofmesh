import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { replayFacts } from '../src/indexer/fact-cache.js'
import { Catalog, initDataDir } from '../src/meshstore/catalog.js'
import { exportSnapshot, importSnapshot } from '../src/meshstore/transfer.js'
import { tmpDir, withSnapshot } from './helpers.js'

describe('FR1080 FR1081 FR3014 snapshot transfer binds replay facts to captured files (#510)', () => {
  it('round-trips an incremental snapshot that reused a failed adapter result', async () => {
    const root = tmpDir('pm-replay-binding-')
    try {
      const repo = path.join(fs.realpathSync(root), 'repo')
      fs.mkdirSync(repo)
      const origin = path.join(root, 'origin'), destination = path.join(root, 'destination')
      const archive = path.join(root, 'snapshot.pms')
      const register = (dataDir: string) => {
        initDataDir(dataDir)
        const catalog = Catalog.open(dataDir)
        try { return catalog.addRepository(repo).id } finally { catalog.close() }
      }
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args])
      fs.writeFileSync(path.join(repo, 'broken.ipynb'), '{')
      const source = path.join(repo, 'main.go')
      fs.writeFileSync(source, 'package main\nfunc Before() {}\n')
      git('init', '-q')
      git('add', '-A')
      git('commit', '-qm', 'initial')
      const repoId = register(origin)
      expect((await indexRepository(origin, repoId)).counts).toMatchObject({ indexed: 1, failed: 1 })

      fs.writeFileSync(source, 'package main\nfunc After() {}\n')
      git('commit', '-qam', 'edit Go source')
      const indexed = await indexRepository(origin, repoId)
      expect(indexed.counts).toMatchObject({ indexed: 1, failed: 1 })
      expect(indexed.reuse).toEqual({ reused: 1, analysed: 1 })

      const manifest = exportSnapshot(origin, repoId, undefined, archive, 'test')
      expect(Object.keys(manifest.files)).toEqual(['main.go'])
      const imported = await importSnapshot(destination, register(destination), archive, 'test')
      expect(imported).toMatchObject({ snapshotId: indexed.snapshotId, files: 1, stale: ['broken.ipynb'] })
      expect(withSnapshot(destination, replayFacts)).toEqual([expect.objectContaining({ adapter: 'syntax', path: 'main.go', content: manifest.files['main.go'] })])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
