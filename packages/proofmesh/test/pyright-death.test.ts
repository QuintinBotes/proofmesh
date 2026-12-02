import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { afterAll, describe, expect, it } from 'vitest'
import { BUILT_IN } from '../src/indexer/languages.js'

// FR8170 to FR8176: a Pyright server that dies is noticed at once, restarted from once, and given up on the second time (#764). FR8176: the behaviours here are traced and have a changelog line.
const python = () => BUILT_IN.find((x) => x.id === 'python')!
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pyright-death-'))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** Six modules of four calls to `helper` each, and the module that declares it. */
const repo = (() => {
  const root = path.join(tmp, 'repo')
  fs.mkdirSync(path.join(root, 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(root, 'pkg/util.py'), 'def helper(x):\n    return x\n')
  fs.writeFileSync(path.join(root, 'pkg/__init__.py'), '')
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(root, `pkg/m${i}.py`), `from pkg.util import helper\n\ndef run${i}():\n    helper(1)\n    helper(2)\n    helper(3)\n    helper(4)\n`)
  return { root, files: [0, 1, 2, 3, 4, 5].map((i) => `pkg/m${i}.py`) }
})()

/**
 * A stand-in for Pyright that answers every definition with `helper`. FAKE_DIE_AT: a list of `file:line` (0-based, the line of a call); it exits on
 * a definition request at any of them. FAKE_STALL_ONCE: the first process, by that marker file, answers no definition at all.
 */
const fake = path.join(tmp, 'fake-pyright.cjs')
fs.writeFileSync(fake, `
const fs = require('fs'); let buf = Buffer.alloc(0), root = ''
const first = (marker) => { if (!marker || fs.existsSync(marker)) return false; fs.writeFileSync(marker, 'x'); return true }
const stall = first(process.env.FAKE_STALL_ONCE), dieAt = (process.env.FAKE_DIE_AT || '').split(',')
const send = (m) => { const s = JSON.stringify(m); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s) }
process.stdin.on('data', (d) => { buf = Buffer.concat([buf, d]); for (;;) {
  const h = buf.indexOf('\\r\\n\\r\\n'); if (h < 0) return
  const len = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, h).toString())[1]); if (buf.length < h + 4 + len) return
  const m = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString()); buf = buf.subarray(h + 4 + len)
  if (m.method === 'initialize') { root = m.params.rootUri; send({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } }) }
  else if (m.method === 'textDocument/definition' && !stall) {
    if (dieAt.includes(m.params.textDocument.uri.split('/').slice(-2).join('/') + ':' + m.params.position.line)) process.exit(1)
    send({ jsonrpc: '2.0', id: m.id, result: { uri: root + '/pkg/util.py', range: { start: { line: 0, character: 4 }, end: { line: 0, character: 10 } } } })
  }
} })
`)

/** Starts the Python adapter on the repository with one server and `env` (the fake one when it names it). */
async function start(env: Record<string, string>) {
  const child = spawn(process.execPath, [python().entry()!], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } })
  const waiting = new Map<number, (v: any) => void>(), logs: string[] = []
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); if (m.method === 'log') logs.push(`${m.params.level}: ${m.params.message}`); else if (m.id !== undefined) waiting.get(m.id)?.(m.result) })
  let id = 0
  const call = (method: string, params: unknown) => new Promise<any>((resolve) => { waiting.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  await call('initialize', { protocol_version: '1.3', workspace: repo.root, repository_root: repo.root, files: [...repo.files, 'pkg/util.py', 'pkg/__init__.py'].map((p) => ({ path: p, language: 'python' })), config: { ...python().config?.(), pyright_servers: '1', pyright_concurrency: '2' } })
  const analyse = async (paths: string[]): Promise<Call[]> => {
    const r = await call('analyze', { paths })
    return r.relationships.filter((x: any) => x.type === 'calls').map((x: any) => ({ path: x.site.path as string, why: x.detail?.why as string | undefined, resolution: x.resolution as string }))
  }
  return { pid: child.pid!, logs, analyse, stop: () => call('shutdown', {}) }
}

type Call = { path: string; why?: string; resolution: string }
/** Every file at once, timed. */
async function run(env: Record<string, string>, during?: (adapterPid: number) => Promise<void>) {
  const a = await start(env), started = Date.now()
  const done = a.analyse(repo.files)
  await during?.(a.pid)
  const calls = await done
  const seconds = (Date.now() - started) / 1000
  await a.stop()
  return { calls, logs: a.logs, seconds }
}
const of = (calls: Call[], file: string) => calls.filter((c) => c.path === file)
const died = (calls: Call[], file: string) => of(calls, file).filter((c) => c.why === 'pyright_died').length
const resolvedAll = (calls: Call[], file: string) => of(calls, file).length === 4 && of(calls, file).every((c) => c.resolution === 'resolved')

describe('FR8170 FR8171 FR8172 FR8173 FR8174 FR8175 a Pyright server that dies is noticed at once', () => {
  it('FR8170 FR8171 FR8172 a server that exits mid-request loses its pending calls as pyright_died at once, and the next file runs on a restarted server', async () => {
    const o = await run({ PROOFMESH_PYRIGHT_TEST_SERVER: fake, FAKE_DIE_AT: 'pkg/m1.py:4' })
    expect(o.seconds).toBeLessThan(20)
    expect(resolvedAll(o.calls, 'pkg/m0.py')).toBe(true)
    // It exits on the second call of m1: that request and the ones after it are lost as a death, not waited out as a timeout.
    expect(died(o.calls, 'pkg/m1.py')).toBeGreaterThanOrEqual(2)
    expect(o.calls.filter((c) => c.why === 'pyright_timeout')).toHaveLength(0)
    for (const f of repo.files.slice(2)) expect(resolvedAll(o.calls, f)).toBe(true)
    expect(o.logs.filter((l) => /^warning: a Pyright server died.*restarted before pkg\/m2\.py/.test(l))).toHaveLength(1)
  }, 120000)

  it('FR8171 FR8172 a server that exits between files is replaced before the next file, which resolves in full', async () => {
    const a = await start({ PROOFMESH_PYRIGHT_TEST_SERVER: fake })
    const before = await a.analyse(['pkg/m0.py'])
    const fakes = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c[1] === String(a.pid) && c.join(' ').includes('fake-pyright'))
    expect(fakes).toHaveLength(1)
    process.kill(Number(fakes[0]![0]), 'SIGKILL')
    await new Promise((r) => setTimeout(r, 500))
    const after = await a.analyse(['pkg/m1.py', 'pkg/m2.py'])
    await a.stop()
    expect([before, after].every((c) => c.every((x) => x.resolution === 'resolved'))).toBe(true)
    expect(a.logs.filter((l) => /^warning: a Pyright server died.*restarted before pkg\/m1\.py/.test(l))).toHaveLength(1)
  }, 120000)

  it('FR8173 FR8174 a second death gives up on the rest of the server\'s files at once, with the reason in the log', async () => {
    // The first server exits in m1, the restarted one in m3 (m2 is whole), and the rest are given up.
    const o = await run({ PROOFMESH_PYRIGHT_TEST_SERVER: fake, FAKE_DIE_AT: 'pkg/m1.py:4,pkg/m3.py:4' })
    expect(o.seconds).toBeLessThan(20)
    expect(resolvedAll(o.calls, 'pkg/m0.py') && resolvedAll(o.calls, 'pkg/m2.py')).toBe(true)
    expect(died(o.calls, 'pkg/m1.py')).toBeGreaterThanOrEqual(2)
    expect(died(o.calls, 'pkg/m3.py')).toBeGreaterThanOrEqual(2)
    for (const f of repo.files.slice(4)) expect(died(o.calls, f)).toBe(4)
    expect(o.calls.filter((c) => c.why === 'pyright_timeout')).toHaveLength(0)
    expect(o.logs.filter((l) => /^warning: a Pyright server died a second time \(pyright_died\).*pkg\/m4\.py/.test(l))).toHaveLength(1)
  }, 120000)

  it('FR8170 FR8171 FR8172 killing the real language server with -9 while it holds a file\'s requests loses them at once and the next file is analysed by a new server', async () => {
    const servers = (pid: number) => execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c[1] === String(pid) && c.join(' ').includes('langserver')).map((c) => Number(c[0]))
    const o = await run({}, async (pid) => {
      const [server] = servers(pid)
      // Stopped, the server answers nothing; killed, what it holds would wait REQUEST_MS if the death went unnoticed.
      process.kill(server!, 'SIGSTOP'); await new Promise((r) => setTimeout(r, 1500)); process.kill(server!, 'SIGKILL')
    })
    expect(o.seconds).toBeLessThan(50)
    expect(died(o.calls, 'pkg/m0.py')).toBe(4)
    expect(o.calls.filter((c) => c.why === 'pyright_timeout')).toHaveLength(0)
    for (const f of repo.files.slice(1)) expect(resolvedAll(o.calls, f)).toBe(true)
  }, 120000)

  it('FR8175 a restart with a request in flight resolves that request as pyright_restarted at once, not after the request timeout', async () => {
    // The first server answers nothing; with a session of one file, the second analyze replaces it while m0's requests are in flight.
    const a = await start({ PROOFMESH_PYRIGHT_TEST_SERVER: fake, FAKE_STALL_ONCE: path.join(tmp, 'stall-once'), PROOFMESH_PYRIGHT_TEST_SESSION_FILES: '1' })
    const started = Date.now()
    const first = a.analyse(['pkg/m0.py'])
    await new Promise((r) => setTimeout(r, 1500))
    const second = await a.analyse(['pkg/m1.py'])
    const lost = await first
    await a.stop()
    expect((Date.now() - started) / 1000).toBeLessThan(20)
    expect(lost.filter((c) => c.why === 'pyright_restarted')).toHaveLength(4)
    expect(resolvedAll(second, 'pkg/m1.py')).toBe(true)
  }, 120000)
})
