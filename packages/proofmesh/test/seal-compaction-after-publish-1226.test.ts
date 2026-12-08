import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Catalog } from '../src/meshstore/catalog.js'
import { createStagingStore, sealAndPublish, sealedPath, settleCompactions } from '../src/meshstore/snapshot.js'
import { tmpDir } from './helpers.js'

// #1226 (FR11820): the replaced snapshot is compacted after the publish, not before it completes.
const events: string[] = []
let release!: () => void
vi.mock('../src/meshstore/delta.js', async (orig) => ({
  ...(await orig<typeof import('../src/meshstore/delta.js')>()),
  startCompaction: (dataDir: string, base: string, head: string) => {
    events.push(`start ${base} ${fs.existsSync(sealedPath(dataDir, head)) ? 'sealed' : 'unsealed'}`)
    return new Promise((resolve) => { release = () => resolve({ id: base }) })
  },
  finishCompaction: () => { events.push('finish'); return true },
}))

describe('#1226 seal publishes before it compacts the replaced snapshot', () => {
  it('FR11820 sealAndPublish resolves with the publish done and the compaction still running; the compaction ends after, and is awaited by settleCompactions', async () => {
    const dataDir = tmpDir('pm-seal-1226-')
    fs.mkdirSync(path.join(dataDir, 'snapshots'), { recursive: true })
    fs.writeFileSync(sealedPath(dataDir, 'snap_old'), 'x')
    const catalog = {
      dataDir,
      currentSnapshot: () => ({ id: 'snap_old' }),
      publishedSnapshots: () => [{ id: 'snap_old' }],
      publish: () => { events.push('publish') },
    } as unknown as Catalog
    const staging = path.join(dataDir, 'staging', 'snap_new', 'staging.db')
    const db = createStagingStore(staging)
    const sealed = sealAndPublish(catalog, db, staging, 'snap_new', 'repo_1')
    // The compaction never ends until released: a seal that waits on it never settles, so it loses this race.
    const first = await Promise.race([sealed.then(() => 'sealed'), new Promise((r) => setTimeout(() => r('waited'), 200))])
    try {
      expect(first).toBe('sealed')
      expect(events).toEqual(['publish', 'start snap_old sealed'])
    } finally {
      release()
      await settleCompactions()
    }
    expect(events).toEqual(['publish', 'start snap_old sealed', 'finish'])
  })
})
