import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { warmAdapter } from '../src/indexer/warm.js'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #1192: a warm adapter left after any index over a fixed 4 GB resident, so a large solution's adapter never stayed warm. The host now sets
// the cap to the adapter's memory budget unless PROOFMESH_WARM_MAX_MB is set, and the next index says at info level when one left for it.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const waitFor = async (ok: () => boolean, ms: number) => { for (const until = Date.now() + ms; !ok() && Date.now() < until;) await new Promise((r) => setTimeout(r, 100)) }

const fresh = (repo: string) => {
  const d = tmpDir('pm-warm-cap-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
/** A warm index: how it reached the adapter, the process it started (only that one is followed: other files share the socket directory), and its log. */
const warmIndex = (d: string, repo: string, dll: boolean, env: Record<string, string> = {}) => {
  const r = cli(['--data-dir', d, 'index', repo], { ...WARM, ...env })
  expect(r.status, r.stderr).toBe(0)
  let how = 'none', pid = 0
  for (const m of r.stderr.matchAll(/"msg":"warm adapter (started|connected)".*?"entry":"([^"]+)"(?:,"pid":(\d+))?/g)) {
    if (m[2]!.endsWith('.dll') !== dll) continue
    how = m[1]!
    if (m[3]) started.add(pid = Number(m[3]))
  }
  return { how, pid, stderr: r.stderr }
}

describe('#1192 a warm adapter keeps a resident cap set from the machine', () => {
  it('FR11520 the host passes the adapter memory budget as the cap, and PROOFMESH_WARM_MAX_MB overrides it', async () => {
    // A stand-in adapter that serves and writes the cap it was started with beside its socket.
    const entry = path.join(tmpDir('pm-warm-cap-entry-'), 'fake.mjs')
    fs.writeFileSync(entry, "import fs from 'node:fs'; import net from 'node:net'\nconst at = process.argv[process.argv.indexOf('--serve') + 1]\nfs.writeFileSync(`${at}.cap`, String(process.env.PROOFMESH_WARM_MAX_MB))\nnet.createServer(() => {}).listen(at)\nsetTimeout(() => process.exit(0), 60000)\n")
    const capOf = async (budgetMb: number) => {
      const c = await warmAdapter(tmpDir('pm-warm-cap-data-'), `repo-${budgetMb}`, 'fake', entry, budgetMb)
      expect(c).toBeDefined()
      started.add(c!.pid)
      c!.socket.destroy()
      const sock = fs.readdirSync(`/tmp/proofmesh-${process.getuid!()}`).map((f) => path.join(`/tmp/proofmesh-${process.getuid!()}`, f)).find((f) => f.endsWith('.sock.pid') && Number(fs.readFileSync(f, 'utf8')) === c!.pid)!.slice(0, -4)
      await waitFor(() => fs.existsSync(`${sock}.cap`), 5000)
      const cap = fs.readFileSync(`${sock}.cap`, 'utf8')
      fs.rmSync(`${sock}.cap`, { force: true })
      process.kill(-c!.pid, 'SIGKILL')
      return cap
    }
    const was = process.env.PROOFMESH_WARM_MAX_MB
    try {
      delete process.env.PROOFMESH_WARM_MAX_MB
      expect(await capOf(12288)).toBe('12288')
      process.env.PROOFMESH_WARM_MAX_MB = '700'
      expect(await capOf(12289)).toBe('700')
    } finally {
      if (was === undefined) delete process.env.PROOFMESH_WARM_MAX_MB
      else process.env.PROOFMESH_WARM_MAX_MB = was
    }
  }, 60_000)

  it.each([['typescript', 'ts-routes', false], ['csharp', 'cs-frameworks', true]] as const)('FR11521 FR11522 FR11523 %s: under the default cap it stays; over a cap it leaves and the next index says so at info level', async (adapter, fixture, dll) => {
    const repo = tmpDir('pm-warm-cap-repo-')
    fs.cpSync(fixtureRepo(fixture), repo, { recursive: true })
    const d = fresh(repo)
    // An index of an unchanged tree reaches no warm adapter (#1230), so each index after the first follows an edit.
    const edit = fs.readdirSync(repo, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith(dll ? '.cs' : '.ts') && !f.includes('node_modules'))!
    let n = 0
    const touch = () => fs.appendFileSync(path.join(repo, edit), `\n// edit ${++n}\n`)
    const first = warmIndex(d, repo, dll)
    expect(first.how).toBe('started')
    // Past the 5 s after an index when it measures itself, it is still there, and the next index connects to it.
    await new Promise((r) => setTimeout(r, 7000))
    expect(alive(first.pid)).toBe(true)
    touch()
    const second = warmIndex(d, repo, dll)
    expect(second.how).toBe('connected')
    expect(second.stderr).not.toContain('over its resident cap')
    // Over PROOFMESH_WARM_MAX_MB it leaves; the next index with the same cap names it, its resident size and the cap at info level, and starts it again.
    touch()
    const capped = warmIndex(d, repo, dll, { PROOFMESH_WARM_MAX_MB: '1' })
    expect(capped.how).toBe('started')
    await waitFor(() => !alive(capped.pid), 20_000)
    expect(alive(capped.pid)).toBe(false)
    touch()
    const after = warmIndex(d, repo, dll, { PROOFMESH_WARM_MAX_MB: '1' })
    expect(after.how).toBe('started')
    const line = after.stderr.split('\n').filter((l) => l.includes('over its resident cap')).map((l) => JSON.parse(l))
    expect(line).toHaveLength(1)
    expect(line[0]).toMatchObject({ level: 'info', adapter, cap_mb: 1 })
    expect(line[0].resident_mb).toBeGreaterThan(1)
  }, 600_000)
})
