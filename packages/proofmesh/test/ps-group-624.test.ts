import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AdapterProcess, PROTOCOL_VERSION } from '../src/indexer/adapter-host.js'
import { tmpDir } from './helpers.js'

// Every `ps` the host runs, with its arguments.
const calls = vi.hoisted(() => [] as string[][])
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return {
    ...real,
    execFile: ((...args: Parameters<typeof real.execFile>) => {
      if (args[0] === 'ps') calls.push([...(args[1] as string[])])
      return real.execFile(...args)
    }) as typeof real.execFile,
  }
})

const memlang = path.join(import.meta.dirname, 'fake-adapters', 'memlang.mjs')
const grouped = process.platform === 'darwin' || process.platform === 'linux'

describe('FR11000, FR11001: the memory sample at the end of a batch lists the adapter\'s own process group, not every process (#624)', () => {
  it.runIf(grouped)('FR11000: the sample asks ps for the adapter\'s group by its pid and still reads the group\'s resident memory', async () => {
    // No timer sample in this test: the only `ps` calls are the ones at the end of initialize and of the batch.
    const a = new AdapterProcess(memlang, 60000, 600000, 'memlang', undefined, 4096)
    try {
      const ws = tmpDir('pm-ws-')
      fs.writeFileSync(path.join(ws, 'a.mem'), 'def a\n')
      await a.initialize({ protocol_version: PROTOCOL_VERSION, workspace: ws, analysis_mode: 'no_execution', files: [], config: { mb_per_file: 30, huge_mb: 400, hold_over_mb: 100 } })
      calls.length = 0
      await a.analyze(['a.mem'])
      expect(calls.length).toBeGreaterThan(0)
      for (const args of calls) {
        expect(args).not.toContain('-A')
        expect(args.slice(0, 2)).toEqual(['-g', expect.stringMatching(/^\d+$/)])
      }
      expect(a.peakRssKb).toBeGreaterThan(30 * 1024)
    } finally { await a.shutdown() }
  })
})
