import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { afterAll, describe, expect, it } from 'vitest'
import { BUILT_IN } from '../src/indexer/languages.js'

// FR8240 to FR8245: a Pyright server that is alive but silent holds a file for two request timeouts, then is treated as dead (#769). FR8246: the behaviours here are traced and have a changelog line.
const python = () => BUILT_IN.find((x) => x.id === 'python')!
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pyright-silent-'))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** Six modules (m0 of 120 calls, which the adapter asks about in three batches of 50, the others of four) and the module that declares `helper`. */
const root = path.join(tmp, 'repo')
fs.mkdirSync(path.join(root, 'pkg'), { recursive: true })
fs.writeFileSync(path.join(root, 'pkg/util.py'), 'def helper(x):\n    return x\n')
fs.writeFileSync(path.join(root, 'pkg/__init__.py'), '')
for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(root, `pkg/m${i}.py`), `from pkg.util import helper\n\ndef run${i}():\n` + Array.from({ length: i ? 4 : 120 }, (_, k) => `    helper(${k})\n`).join(''))
const files = [0, 1, 2, 3, 4, 5].map((i) => `pkg/m${i}.py`)

/** A stand-in for Pyright that answers every definition with `helper`; FAKE_STALL_ONCE (a marker file) makes the first process silent, FAKE_STALL_ALL every one. */
const fake = path.join(tmp, 'fake-pyright.cjs')
fs.writeFileSync(fake, `
const fs = require('fs'); let buf = Buffer.alloc(0), root = ''
const first = (marker) => { if (!marker || fs.existsSync(marker)) return false; fs.writeFileSync(marker, 'x'); return true }
const stall = !!process.env.FAKE_STALL_ALL || first(process.env.FAKE_STALL_ONCE)
const send = (m) => { const s = JSON.stringify(m); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s) }
process.stdin.on('data', (d) => { buf = Buffer.concat([buf, d]); for (;;) {
  const h = buf.indexOf('\\r\\n\\r\\n'); if (h < 0) return
  const len = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, h).toString())[1]); if (buf.length < h + 4 + len) return
  const m = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString()); buf = buf.subarray(h + 4 + len)
  if (m.method === 'initialize') { root = m.params.rootUri; send({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } }) }
  else if (m.method === 'textDocument/definition' && !stall) send({ jsonrpc: '2.0', id: m.id, result: { uri: root + '/pkg/util.py', range: { start: { line: 0, character: 4 }, end: { line: 0, character: 10 } } } })
} })
`)

type Call = { path: string; why?: string; resolution: string }
/** Runs the Python adapter over every file with one server and `env`; `during` gets the adapter's pid once the files are sent. */
async function run(env: Record<string, string>, during?: (adapterPid: number) => Promise<void>) {
  const child = spawn(process.execPath, [python().entry()!], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } })
  const waiting = new Map<number, (v: any) => void>(), logs: string[] = []
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); if (m.method === 'log') logs.push(`${m.params.level}: ${m.params.message}`); else if (m.id !== undefined) waiting.get(m.id)?.(m.result) })
  let id = 0
  const call = (method: string, params: unknown) => new Promise<any>((resolve) => { waiting.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  await call('initialize', { protocol_version: '1.3', workspace: root, repository_root: root, files: [...files, 'pkg/util.py', 'pkg/__init__.py'].map((p) => ({ path: p, language: 'python' })), config: { ...python().config?.(), pyright_servers: '1', pyright_concurrency: '2' } })
  const started = Date.now(), done = call('analyze', { paths: files })
  await during?.(child.pid!)
  const r = await done
  const seconds = (Date.now() - started) / 1000
  await call('shutdown', {})
  const calls: Call[] = r.relationships.filter((x: any) => x.type === 'calls').map((x: any) => ({ path: x.site.path as string, why: x.detail?.why as string | undefined, resolution: x.resolution as string }))
  return { calls, logs, seconds }
}
const why = (calls: Call[], w: string) => calls.filter((c) => c.why === w).length
const resolvedAll = (calls: Call[], file: string) => calls.filter((c) => c.path === file).length === 4 && calls.filter((c) => c.path === file).every((c) => c.resolution === 'resolved')

describe('FR8240 FR8241 FR8242 FR8243 FR8244 FR8245 a Pyright server that is alive but silent is replaced after two timeouts', () => {
  it('FR8240 FR8241 FR8243 FR8245 a silent server costs two request timeouts, not one per call, and the session continues on a restarted one', async () => {
    const o = await run({ PROOFMESH_PYRIGHT_TEST_SERVER: fake, FAKE_STALL_ONCE: path.join(tmp, 'stall-once'), PROOFMESH_PYRIGHT_TEST_REQUEST_MS: '1000' })
    expect(o.seconds).toBeLessThan(20)
    // m0's first batch of 50 waited the timeout; the 70 calls of its other two batches were lost as a stall at once (before the fix each batch waited its own timeout).
    expect(why(o.calls, 'pyright_timeout')).toBe(50)
    expect(why(o.calls, 'pyright_stalled')).toBe(70)
    for (const f of files.slice(1)) expect(resolvedAll(o.calls, f)).toBe(true)
    expect(o.logs.filter((l) => /^warning: a Pyright server went silent \(pyright_stalled\); restarted before pkg\/m1\.py/.test(l))).toHaveLength(1)
  }, 120000)

  it('FR8244 FR8245 a second stall gives up on the session\'s remaining files at once, with the reason in the log', async () => {
    const o = await run({ PROOFMESH_PYRIGHT_TEST_SERVER: fake, FAKE_STALL_ALL: '1', PROOFMESH_PYRIGHT_TEST_REQUEST_MS: '1000' })
    expect(o.seconds).toBeLessThan(20)
    expect(o.calls).toHaveLength(140)
    expect(o.calls.every((c) => c.resolution === 'unresolved')).toBe(true)
    // At most one round of timeouts per server (two files in flight), every other call lost as a stall without waiting.
    expect(why(o.calls, 'pyright_timeout')).toBeLessThanOrEqual(54)
    expect(why(o.calls, 'pyright_timeout') + why(o.calls, 'pyright_stalled')).toBe(140)
    expect(o.logs.filter((l) => /^warning: a Pyright server went silent a second time \(pyright_stalled\)/.test(l))).toHaveLength(1)
  }, 120000)

  it('FR8240 FR8241 FR8242 stopping the real language server with SIGSTOP during an index ends it within seconds and later files are analysed by a new server', async () => {
    const servers = (pid: number) => execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c[1] === String(pid) && c.join(' ').includes('langserver')).map((c) => Number(c[0]))
    let stopped = 0
    const o = await run({ PROOFMESH_PYRIGHT_TEST_REQUEST_MS: '5000' }, async (pid) => { stopped = servers(pid)[0]!; process.kill(stopped, 'SIGSTOP') })
    expect(o.seconds).toBeLessThan(60)
    expect(why(o.calls, 'pyright_timeout')).toBeLessThanOrEqual(50)
    expect(why(o.calls, 'pyright_stalled')).toBeGreaterThanOrEqual(70)
    for (const f of files.slice(1)) expect(resolvedAll(o.calls, f)).toBe(true)
    // The stopped server was killed, not left behind.
    expect(() => process.kill(stopped, 0)).toThrow()
  }, 120000)
})
