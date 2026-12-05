import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdapterProcess, PROTOCOL_VERSION } from '../src/indexer/adapter-host.js'
import type { InitializeRequest } from '../src/core/generated.js'
import { tmpDir } from './helpers.js'

const silent = path.join(import.meta.dirname, 'fake-adapters', 'slow-silent.mjs')
const init = (): InitializeRequest => ({ protocol_version: PROTOCOL_VERSION, workspace: tmpDir('pm-ws-'), analysis_mode: 'no_execution', files: [] })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The fake adapter answers analyze after 600 ms without a message; the clock jumps ahead by hand and then stands still, which is what a call that spans a sleep looks like to a timer that kept counting it. */
async function run(jumpMs: number) {
  let frozen: number | undefined
  const a = new AdapterProcess(silent, 400)
  a.clock = { now: () => frozen ?? Date.now(), heartbeatMs: 20 }
  await a.initialize(init())
  const call = a.analyze([])
  await sleep(100)
  if (jumpMs) frozen = Date.now() + jumpMs
  return { a, call }
}

describe('a machine sleep is not adapter silence (#1181)', () => {
  it('FR11500 FR11501 a sleep longer than the silence limit does not stop the adapter, and the call completes', async () => {
    const { a, call } = await run(60000)
    await expect(call).resolves.toEqual({ symbols: [], relationships: [], file_results: [], diagnostics: [] })
    await a.shutdown()
  })

  it('FR11502 an adapter silent for the limit in awake time is still stopped', async () => {
    const { a, call } = await run(0)
    await expect(call).rejects.toThrow('analyze timed out: no message from the adapter for 400 ms')
    await a.shutdown()
  })

  it('FR11503 no heartbeat remains when nothing is pending', async () => {
    const a = new AdapterProcess(silent, 1000)
    await a.initialize(init())
    const hb = () => (a as unknown as { heartbeat?: unknown }).heartbeat
    expect(hb()).toBeUndefined()
    const call = a.analyze([])
    expect(hb()).toBeDefined()
    await call
    expect(hb()).toBeUndefined()
    await a.shutdown()
  })
})
