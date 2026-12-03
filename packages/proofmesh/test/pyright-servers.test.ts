import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { describe, expect, it } from 'vitest'
import { BUILT_IN } from '../src/indexer/languages.js'
import { fixtureRepo } from './helpers.js'

// FR7807: the behaviours here are traced and have a changelog line.
const python = () => BUILT_IN.find((x) => x.id === 'python')!

/** Starts the Python adapter with the memory budget the host gives it on a large machine (the machine's own memory would cap the server count at 2 on a 16 GB CI runner), on the py-shop fixture with `servers` Pyright servers, asks for every file in two chunks and shuts down. */
async function run(servers: number | undefined, opts: { stallLargest?: boolean; concurrency?: number } = {}) {
  const root = fixtureRepo('py-shop')
  const files: string[] = []
  const walk = (d: string) => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!/^(\.venv|\.git|__pycache__)$/.test(e.name)) walk(p) } else if (e.name.endsWith('.py')) files.push(p) } }
  walk('.'); files.sort()
  const child = spawn(process.execPath, ['--max-old-space-size=24576', python().entry()!], { stdio: ['pipe', 'pipe', 'ignore'] })
  const waiting = new Map<number, (v: any) => void>()
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); if (m.id !== undefined) waiting.get(m.id)?.(m.result) })
  let id = 0
  const call = (method: string, params: unknown) => new Promise<any>((resolve) => { waiting.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const init = await call('initialize', { protocol_version: '1.3', workspace: root, repository_root: root, files: files.map((p) => ({ path: p, language: 'python' })), config: { ...python().config?.(), ...(servers ? { pyright_servers: String(servers) } : {}), ...(opts.concurrency ? { pyright_concurrency: String(opts.concurrency) } : {}) } })
  const servingNow = execFileSync('ps', ['-A', '-o', 'ppid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.trim().startsWith(`${child.pid} `) && l.includes('langserver')).length
  const rows: string[] = []
  // A server that never answers: stopped after the handshake, it keeps whichever file it took until the request timeout.
  // With two servers the two largest files are dealt to different ones.
  const stall = opts.stallLargest ? [...files].sort((a, b) => fs.statSync(path.join(root, b)).size - fs.statSync(path.join(root, a)).size).slice(0, 2).sort() : undefined
  const stopped = stall ? execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c[1] === String(child.pid) && c.join(' ').includes('langserver'))[0]?.[0] : undefined
  if (stopped) process.kill(Number(stopped), 'SIGSTOP')
  for (const chunk of stall ? [stall] : [files.slice(0, 3), files.slice(3)]) {
    const r = await call('analyze', { paths: chunk })
    expect(r.file_results.map((f: { path: string }) => f.path)).toEqual(chunk)
    rows.push(...r.relationships.map((x: unknown) => JSON.stringify(x)), ...r.symbols.map((x: unknown) => JSON.stringify(x)))
  }
  if (stopped) process.kill(Number(stopped), 'SIGCONT')
  await call('shutdown', {})
  return { servingNow, toolchain: init.adapter.toolchain as Record<string, string>, asked: rows, rows: [...rows].sort(), stall }
}

describe('FR7800 FR7801 FR7802 a Python repository is spread over several Pyright servers', () => {
  it('FR7802 PROOFMESH_PYRIGHT_SERVERS reaches the adapter as pyright_servers, and only when set', () => {
    const before = process.env.PROOFMESH_PYRIGHT_SERVERS
    try {
      delete process.env.PROOFMESH_PYRIGHT_SERVERS
      expect(python().config?.()).toEqual({ pyright_unannotated: 'on' })
      process.env.PROOFMESH_PYRIGHT_SERVERS = '3'
      expect(python().config?.()).toEqual({ pyright_unannotated: 'on', pyright_servers: '3' })
    } finally { if (before === undefined) delete process.env.PROOFMESH_PYRIGHT_SERVERS; else process.env.PROOFMESH_PYRIGHT_SERVERS = before }
  })

  it('FR7800 FR7801 three servers run, and every call and symbol equals what one server answers', async () => {
    const one = await run(1), three = await run(3), small = await run(undefined)
    expect(one.servingNow).toBe(1)
    expect(three.servingNow).toBe(3)
    // Six files are far below one server per 150 files, so an unset number stays at one.
    expect(small.servingNow).toBe(1)
    expect(three.rows.length).toBeGreaterThan(20)
    expect(three.rows).toEqual(one.rows)
  }, 240000)

  it('FR7803 a server that answers nothing leaves only its own file\'s calls unresolved as pyright_timeout; the other server\'s file resolves', async () => {
    const { rows, stall } = await run(2, { stallLargest: true })
    const calls = rows.map((r) => JSON.parse(r)).filter((r) => r.type === 'calls')
    const timedOut = (path: string) => calls.filter((c) => c.site.path === path && c.detail?.why === 'pyright_timeout').length
    const stuck = stall!.filter((f) => timedOut(f) > 0)
    expect(stuck).toHaveLength(1)
    expect(timedOut(stall!.find((f) => f !== stuck[0])!)).toBe(0)
    expect(calls.filter((c) => c.site.path === stall!.find((f) => f !== stuck[0])).length).toBeGreaterThan(0)
  }, 240000)

  it('FR7804 FR7805 FR7806 FR9190 the same number of servers gives byte-identical rows however many run at once, and the number is not in the toolchain', async () => {
    const wide = await run(3, { concurrency: 3 }), narrow = await run(3, { concurrency: 1 }), two = await run(2), one = await run(1)
    expect(JSON.stringify(narrow.asked)).toBe(JSON.stringify(wide.asked))
    // #861: a file's facts do not depend on the number, so crossing a multiple of 150 files re-keys nothing.
    expect(wide.rows).toEqual(two.rows)
    for (const t of [wide, two, one]) expect(t.toolchain.pyright_servers).toBeUndefined()
    expect(JSON.stringify(wide.toolchain)).toBe(JSON.stringify(one.toolchain))
  }, 240000)
})
