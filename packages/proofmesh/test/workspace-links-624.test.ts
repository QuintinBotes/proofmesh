import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { syncWorkspace } from '../src/indexer/coordinator.js'
import { tmpDir } from './helpers.js'

// As root the workspace holds copies, never links (FR8827).
const linking = process.platform !== 'win32' && process.getuid?.() !== 0
afterEach(() => vi.restoreAllMocks())

describe('FR11282, FR11283: the workspace links of a first index are made together on the thread pool, not one at a time (#624)', () => {
  it.skipIf(!linking)('FR11282 scenario 1: every link is asked for before the first is made, and the workspace holds each object linked', async () => {
    const data = tmpDir(), dir = path.join(data, 'staging', 'workspace', 'repo_x'), store = new EvidenceStore(data)
    const files = Array.from({ length: 20 }, (_, i) => ({ path: `src/d${i % 3}/f${i}.ts`, hash: store.put(Buffer.from(`export const f${i} = ${i}\n`)) }))
    const link = fs.promises.link, asked: string[] = [], made: string[] = []
    let askedAtFirst: number | undefined
    vi.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => { asked.push(String(to)); await new Promise((r) => setTimeout(r, 5)); await link(from, to); made.push(String(to)); askedAtFirst ??= asked.length })
    const linkSync = vi.spyOn(fs, 'linkSync')
    await syncWorkspace(dir, files, store)
    expect(linkSync).not.toHaveBeenCalled()
    expect(asked).toHaveLength(files.length)
    expect(made).toHaveLength(files.length)
    expect(askedAtFirst).toBe(files.length)
    for (const f of files) expect(fs.statSync(path.join(dir, f.path)).ino).toBe(fs.statSync(store.objectPath(f.hash)).ino)
  })

  it.skipIf(!linking)('FR11282 scenario 2: a link that cannot be made gives a copy, as before', async () => {
    const data = tmpDir(), dir = path.join(data, 'staging', 'workspace', 'repo_x'), store = new EvidenceStore(data)
    const hash = store.put(Buffer.from('export const a = 1\n'))
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('cross-device link'), { code: 'EXDEV' }))
    await syncWorkspace(dir, [{ path: 'a.ts', hash }], store)
    expect(fs.readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe('export const a = 1\n')
    expect(fs.statSync(path.join(dir, 'a.ts')).ino).not.toBe(fs.statSync(store.objectPath(hash)).ino)
  })
})
