import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { expectedFor, fixtureRepo, indexedDataDir, tmpDir, tool } from './helpers.js'
import type { CheckBoundariesData } from '../src/core/generated.js'

const root = tmpDir(), repo = path.join(root, 'shop')
let index: Awaited<ReturnType<typeof indexedDataDir>>
const sites = (d: CheckBoundariesData) => d.violations.map(v => [v.path, v.line, v.type, v.basis])

describe('FR10870 FR10871 FR10875 a boundary check past its time limit (#1078)', () => {
  beforeAll(async () => {
    fs.cpSync(fixtureRepo('boundaries'), repo, { recursive: true })
    index = await indexedDataDir(repo)
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('lists the violations of the resolved edges and of the candidate calls, in order, as before', () => {
    expect(sites(tool(index.dataDir, 'check_boundaries', {}).data as unknown as CheckBoundariesData)).toEqual(expectedFor('boundaries'))
  })

  it('answers with the violations found so far, a whole prefix, and a cursor to the rest when any is listed', () => {
    const real = Date.now.bind(Date)
    // The clock jumps past timeout_ms after the nth reading, at every point of the check in turn.
    let partial = 0, empty = 0
    for (let n = 1; n < 40; n++) {
      let reads = 0
      vi.spyOn(Date, 'now').mockImplementation(() => real() + (++reads > n ? 60_000 : 0))
      const env = tool(index.dataDir, 'check_boundaries', { limits: { timeout_ms: 5000 } })
      vi.restoreAllMocks()
      const data = env.data as unknown as CheckBoundariesData
      expect(expectedFor('boundaries').slice(0, data.violations.length)).toEqual(sites(data))
      // A clock that jumps after the check is the envelope's timeout, over a whole answer.
      if (!env.limitations.join(' ').includes('The check stopped at timeout_ms 5000')) { expect(sites(data)).toEqual(expectedFor('boundaries')); continue }
      expect(env.completion.stop_reasons).toContain('timeout')
      if (!data.violations.length) { empty++; expect(env.completion.next_cursor).toBeNull(); continue }
      partial++
      const rest = tool(index.dataDir, 'check_boundaries', { cursor: env.completion.next_cursor })
      expect([...sites(data), ...sites(rest.data as unknown as CheckBoundariesData)]).toEqual(expectedFor('boundaries'))
    }
    expect(partial).toBeGreaterThan(0)
    expect(empty).toBeGreaterThan(0)
  })
})
