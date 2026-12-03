import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import readline from 'node:readline'
import { describe, expect, it } from 'vitest'
import { buildCensus } from '../src/indexer/census.js'
import { tmpDir } from './helpers.js'

// #895, FR9730 to FR9733 (FR9734: the entries and the changelog line): the syntax tier reads a large C# file in time linear enough for a batch of them,
// says when each file is done so the core's silence timeout is per file, and fails alone a file whose parse passes its step limit, saying why.
const entry = createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax')

/** One class of `n` methods, each calling through a field, a local and another method: the shape of a large compiler test file. */
const many = (n: number) => ['namespace Big', '{', '    public class Many', '    {', '        private Helper h = new Helper();',
  ...Array.from({ length: n }, (_, i) => `        public void M${i}() { h.Run(${i}); h.Check("x"); M${(i + 1) % n}(); var s = new Helper(); s.Run(${i}); }`),
  '    }', '}', ''].join('\n')

type Message = { id?: number; method?: string; params?: { level: string; message: string }; result?: { symbols: Array<Record<string, unknown>>; relationships: Array<Record<string, any>>; file_results: Array<Record<string, unknown>>; diagnostics: Array<{ message: string }> } }

/** Initializes the syntax adapter on `files` and analyses them in one batch; every message it wrote, in order. */
async function analyse(files: Record<string, string>, env: Record<string, string> = {}, language = 'csharp'): Promise<Message[]> {
  const ws = tmpDir('pm-895-')
  for (const [p, text] of Object.entries(files)) fs.writeFileSync(path.join(ws, p), text)
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } })
  const messages: Message[] = []
  const send = (id: number, method: string, params: unknown) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  const answered = new Map<number, () => void>()
  readline.createInterface({ input: child.stdout }).on('line', (line) => { const m = JSON.parse(line) as Message; messages.push(m); if (m.id !== undefined) answered.get(m.id)?.() })
  const ask = (id: number, method: string, params: unknown) => new Promise<void>((resolve) => { answered.set(id, resolve); send(id, method, params) })
  await ask(1, 'initialize', { protocol_version: '1.1', workspace: ws, analysis_mode: 'no_execution', files: Object.keys(files).map((p) => ({ path: p, content_hash: '0'.repeat(64), language })) })
  await ask(2, 'analyze', { paths: Object.keys(files) })
  child.kill()
  return messages
}

describe('#895 the syntax tier and a batch of large C# files', () => {
  it('FR9730 reads a class of 3,000 methods and 15,000 calls in seconds, each call from the method it sits in', async () => {
    const started = Date.now()
    const reply = (await analyse({ 'Many.cs': many(3000) })).find((m) => m.id === 2)!.result!
    // It took minutes before: each call asked every definition for its parent, and each field's receiver scanned the whole class body.
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(reply.file_results).toEqual([{ path: 'Many.cs', status: 'ok', capabilities: expect.objectContaining({ syntax: 'complete' }) }])
    expect(reply.symbols).toHaveLength(3003)
    // Five calls a method, and the field's `new Helper()`.
    expect(reply.relationships.filter((r) => r.type === 'calls')).toHaveLength(15001)
    const id = (name: string) => reply.symbols.find((s) => s.name === name)!.local_id
    const call = (callee: string, from: string) => reply.relationships.filter((r) => r.detail.callee === callee && r.source.symbol === id(from))
    expect(call('M1', 'M0')).toHaveLength(1)
    expect(call('M0', 'M2999')).toHaveLength(1)
    expect(call('Run', 'M1500').map((r) => r.detail)).toEqual([
      expect.objectContaining({ qualifier: 'h', receiver_type: 'Helper', receiver_how: 'declared' }),
      expect.objectContaining({ qualifier: 's', receiver_type: 'Helper', receiver_how: 'new' }),
    ])
  }, 120_000)

  it('FR9731 says when each file of a batch is analysed, before it answers the batch', async () => {
    const messages = await analyse({ 'A.cs': many(5), 'B.cs': 'class B { }\n', 'C.cs': many(7) })
    const logs = messages.filter((m) => m.method === 'log').map((m) => m.params!.message)
    expect(logs).toEqual(['analysed A.cs', 'analysed B.cs', 'analysed C.cs'])
    expect(messages.at(-1)!.id).toBe(2)
  }, 60_000)

  it('FR9732 fails alone, with parse_step_limit and the reason, a file whose parse passes the step limit', async () => {
    const reply = (await analyse({ 'Small.cs': 'class S { }\n', 'Many.cs': many(300) }, { PROOFMESH_TEST_SYNTAX_PARSE_STEPS: '3' })).find((m) => m.id === 2)!.result!
    expect(reply.file_results).toEqual([
      { path: 'Small.cs', status: 'ok', capabilities: expect.objectContaining({ syntax: 'complete' }) },
      { path: 'Many.cs', status: 'failed', detail: 'parse_step_limit', capabilities: { text: 'complete', syntax: 'failed' } },
    ])
    expect(reply.symbols.every((s) => s.path === 'Small.cs')).toBe(true)
    expect(reply.diagnostics.map((d) => d.message)).toEqual(['could not parse Many.cs: the parse passed 3 steps and was stopped: the file is too large or too deeply nested for the syntax tier'])
  }, 60_000)

  it('FR9735 a call in an inline Go handler is the handler\'s, not the function that registers it', async () => {
    const go = ['package main', 'import "github.com/gin-gonic/gin"', 'func register(r *gin.Engine, svc *Svc) {', '\tr.GET("/x", func(c *gin.Context) { svc.Do() })', '\tsvc.Other()', '}', ''].join('\n')
    const reply = (await analyse({ 'main.go': go }, {}, 'go')).find((m) => m.id === 2)!.result!
    const source = (callee: string) => reply.relationships.find((r) => r.type === 'calls' && r.detail.callee === callee)!.source.symbol
    const register = reply.symbols.find((x) => x.name === 'register')!.local_id
    expect(source('Other')).toBe(register)
    expect(source('Do')).not.toBe(register)
    expect(reply.symbols.find((x) => x.local_id === source('Do'))).toMatchObject({ kind: 'function' })
  }, 60_000)

  it('FR9736 the syntax adapter is at least 0.8.2', async () => {
    const v = (await analyse({ 'A.cs': 'class A { }\n' })).find((m) => m.id === 1)!.result as unknown as { adapter: { version: string } }
    const [a, b, c] = v.adapter.version.split('.').map(Number)
    expect(a! * 1e6 + b! * 1e3 + c!).toBeGreaterThanOrEqual(8002)
  })

  it('FR9733 names in the census remedy why the adapter that handed files to the syntax tier stopped', () => {
    const row = (failures?: Record<string, string>) => buildCensus([{ label: { language: 'C#', kind: 'code' }, disposition: 'indexed', detail: 'adapter_failed:csharp', capabilities: { tier: 'syntax' } }], failures ? { failures } : {})[0]!
    expect(row({ csharp: 'adapter csharp analyze timed out: no message from the adapter for 60000 ms (stopped with SIGKILL)' }).remedy).toBe('The csharp adapter failed on these files, so the syntax tier read them; it stopped with: adapter csharp analyze timed out: no message from the adapter for 60000 ms (stopped with SIGKILL).')
    expect(row().remedy).toBe("The csharp adapter failed on these files, so the syntax tier read them; the job's result and the snapshot's `fallbacks` say why.")
  })
})
