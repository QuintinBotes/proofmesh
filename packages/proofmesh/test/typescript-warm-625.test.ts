import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CLI, cli, fixtureRepo, tmpDir } from './helpers.js'

// #625: with --warm the TypeScript adapter outlives the index as a warm process per repository and data directory, and the next index
// connects to it instead of starting it; it keeps the files it parsed and bound, so the next index parses only what changed. A warm index
// must seal what a cold index of the same tree seals, whatever changed between them, and anything wrong with the warm process starts the
// adapter cold. FR11220 to FR11224 are the trace; FR11226 lists them, with FR11225 (plugin.test.ts).
const SOCKETS = `/tmp/proofmesh-${process.getuid!()}`
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-warm-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
/** A warm index, and how it reached the adapter: connected to a warm process, started one, or fell back to a cold one. */
const warmIndex = (d: string, repo: string, env: Record<string, string> = {}) => {
  const r = cli(['--data-dir', d, 'index', repo], { ...WARM, ...env })
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*"pid":(\d+)/g)) started.add(Number(m[1]))
  const how = r.stderr.includes('warm adapter failed') ? 'cold' : r.stderr.includes('"warm adapter started"') ? 'started' : r.stderr.includes('"warm adapter connected"') ? 'connected' : 'none'
  return { id: snapshotOf(r.stdout), how }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes the tree warm and cold and checks both seal the same snapshot. */
const same = (warm: string, repo: string, env: Record<string, string> = {}) => {
  const w = warmIndex(warm, repo, env), cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo], env).stdout)
  expect(w.id).toBe(c)
  expect(dump(warm, w.id)).toBe(dump(cold, c))
  return w.how
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const sources = (repo: string) => fs.readdirSync(repo, { recursive: true }).map(String).filter((f) => /\.ts$/.test(f) && !/(^|[/\\])node_modules[/\\]|\.d\.ts$/.test(f)).sort()
const pids = () => new Set(fs.existsSync(SOCKETS) ? fs.readdirSync(SOCKETS).filter((f) => f.endsWith('.pid')).map((f) => Number(fs.readFileSync(path.join(SOCKETS, f), 'utf8'))) : [])
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const waitFor = async (ok: () => boolean, ms: number) => { for (const until = Date.now() + ms; !ok() && Date.now() < until;) await new Promise((r) => setTimeout(r, 100)) }

describe('#625 a warm TypeScript adapter seals what a cold one seals', () => {
  it.each(['ts-routes', 'ts-typeorm', 'ts-prisma', 'ts-vue'])('FR11220 FR11221 %s: edits, an added and a deleted file, a package and a configuration change', (fixture) => {
    const repo = tmpDir('pm-warm-repo-')
    fs.cpSync(fixtureRepo(fixture), repo, { recursive: true })
    const files = sources(repo), first = files[0]!, last = files[files.length - 1]!
    const warm = fresh(repo)
    expect(same(warm, repo)).toBe('started')
    // An edit; another edit of the same file; an added file importing it; the edit reverted.
    const was = fs.readFileSync(path.join(repo, first), 'utf8')
    fs.appendFileSync(path.join(repo, first), '\nexport function warmEdited(): number { return 1 }\n')
    expect(same(warm, repo)).toBe('connected')
    fs.appendFileSync(path.join(repo, first), '\nexport function warmEditedAgain(n: number): string { return String(n) }\n')
    expect(same(warm, repo)).toBe('connected')
    write(repo, 'src/warm-added.ts', `import { warmEdited } from './${path.posix.relative('src', first.split(path.sep).join('/')).replace(/\.ts$/, '')}'\nexport const added = () => warmEdited()\n`)
    expect(same(warm, repo)).toBe('connected')
    fs.writeFileSync(path.join(repo, first), was)
    expect(same(warm, repo)).toBe('connected')
    // A cold index of the same data directory in between, which adds to the adapter's stores; the warm process reads them as they are now.
    write(repo, 'src/warm-cold.ts', 'export function zebraQuokka(narwhal: string): string { return narwhal }\n')
    expect(cli(['--data-dir', warm, 'index', repo]).status).toBe(0)
    write(repo, 'src/warm-cold.ts', 'export function zebraQuokka(narwhal: string): string { return narwhal + "!" }\nexport const axolotl = zebraQuokka\n')
    expect(same(warm, repo)).toBe('connected')
    // A deleted file; an installed package the repository depends on, then another version of it with other declarations (it is read from
    // node_modules, never captured).
    fs.rmSync(path.join(repo, 'src/warm-added.ts'))
    if (last !== first) fs.rmSync(path.join(repo, last))
    expect(same(warm, repo)).toBe('connected')
    const manifest = path.join(repo, 'package.json'), pkg = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : {}
    fs.writeFileSync(manifest, JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, 'warm-pkg': '^1.0.0' } }))
    write(repo, 'node_modules/warm-pkg/package.json', '{"name":"warm-pkg","version":"1.0.0","types":"index.d.ts"}\n')
    write(repo, 'node_modules/warm-pkg/index.d.ts', 'export declare function pkgCall(a: string): number\n')
    write(repo, 'src/warm-uses.ts', "import { pkgCall } from 'warm-pkg'\nexport const use = () => pkgCall('x')\n")
    expect(same(warm, repo)).toBe('connected')
    write(repo, 'node_modules/warm-pkg/index.d.ts', 'export declare function pkgCall(a: string, b?: boolean): string\n')
    write(repo, 'node_modules/warm-pkg/package.json', '{"name":"warm-pkg","version":"1.0.1","types":"index.d.ts"}\n')
    expect(same(warm, repo)).toBe('connected')
    // The configuration: other compiler options, so the programs' options change.
    const config = path.join(repo, 'tsconfig.json'), options = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')) : {}
    fs.writeFileSync(config, JSON.stringify({ ...options, compilerOptions: { ...options.compilerOptions, strict: true, noImplicitAny: false } }))
    expect(same(warm, repo)).toBe('connected')
  }, 600_000)

  it('FR11222 a warm process that died, left, or is held by another connection is replaced by a cold start, and a warm one comes back', async () => {
    const repo = tmpDir('pm-warm-repo-')
    fs.cpSync(fixtureRepo('ts-routes'), repo, { recursive: true })
    const file = path.join(repo, sources(repo)[0]!)
    const warm = fresh(repo)
    const before = pids()
    expect(same(warm, repo)).toBe('started')
    const [pid] = [...pids()].filter((p) => !before.has(p))
    expect(pid && alive(pid)).toBeTruthy()
    // Killed between indexes: the next index starts another.
    process.kill(-pid!, 'SIGKILL')
    await waitFor(() => !alive(pid!), 5000)
    fs.appendFileSync(file, '\nexport const afterCrash = 1\n')
    expect(same(warm, repo)).toBe('started')
    // Held by another connection: the index starts the adapter cold and still seals what a cold index seals.
    const sock = fs.readdirSync(SOCKETS).filter((f) => f.endsWith('.sock')).map((f) => path.join(SOCKETS, f)).find((f) => !before.has(Number(fs.readFileSync(`${f}.pid`, 'utf8'))) && alive(Number(fs.readFileSync(`${f}.pid`, 'utf8'))))!
    const { createConnection } = await import('node:net')
    const holder = createConnection(sock)
    await new Promise((r) => holder.once('connect', r))
    fs.appendFileSync(file, '\nexport const whileHeld = 1\n')
    expect(same(warm, repo)).toBe('cold')
    holder.destroy()
    // Idle past PROOFMESH_WARM_IDLE_MS, it leaves; the next index starts one again.
    const idle = { PROOFMESH_WARM_IDLE_MS: '300' }
    fs.appendFileSync(file, '\nexport const idle = 1\n')
    expect(same(warm, repo, idle)).toBe('started')
    const now = [...pids()].filter((p) => !before.has(p) && alive(p))
    await waitFor(() => now.every((p) => !alive(p)), 10_000)
    expect(now.filter(alive)).toEqual([])
    // Over PROOFMESH_WARM_MAX_MB once an index ends, it leaves too.
    fs.appendFileSync(file, '\nexport const capped = 1\n')
    expect(same(warm, repo, { PROOFMESH_WARM_MAX_MB: '1' })).toBe('started')
    const capped = [...pids()].filter((p) => !before.has(p) && alive(p))
    await waitFor(() => capped.every((p) => !alive(p)), 15_000)
    expect(capped.filter(alive)).toEqual([])
  }, 600_000)

  it('FR11223 another build of the adapter gets a warm process of its own, and the old one is asked to leave', async () => {
    const repo = tmpDir('pm-warm-repo-')
    fs.cpSync(fixtureRepo('ts-routes'), repo, { recursive: true })
    const warm = fresh(repo)
    const before = pids()
    expect(same(warm, repo)).toBe('started')
    const old = [...pids()].filter((p) => !before.has(p))
    // A copy of the adapter that differs by a comment is another build: another snapshot identity, and another warm process.
    const entry = path.join(tmpDir('pm-warm-entry-'), 'main.mjs')
    const shipped = path.join(path.dirname(fixtureRepo('ts-routes')), '..', '..', 'adapters', 'typescript', 'dist', 'main.mjs')
    fs.writeFileSync(entry, `${fs.readFileSync(shipped, 'utf8')}\n// another build\n`)
    // It loads TypeScript from beside itself, as the shipped one does.
    fs.symlinkSync(path.join(path.dirname(shipped), '..', 'node_modules'), path.join(path.dirname(entry), 'node_modules'))
    expect(same(warm, repo, { PROOFMESH_TS_ADAPTER: entry })).toBe('started')
    await waitFor(() => old.every((p) => !alive(p)), 10_000)
    expect(old.filter(alive)).toEqual([])
  }, 600_000)

  it('FR11224 indexes of two repositories run at once, each with its own warm process', async () => {
    const repos = ['ts-routes', 'ts-typeorm'].map((f) => { const r = tmpDir('pm-warm-repo-'); fs.cpSync(fixtureRepo(f), r, { recursive: true }); return r })
    const d = tmpDir('pm-warm-')
    expect(cli(['--data-dir', d, 'init']).status).toBe(0)
    for (const r of repos) expect(cli(['--data-dir', d, 'repo', 'add', r]).status).toBe(0)
    const run = (repo: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const c = spawn(process.execPath, [CLI, '--data-dir', d, 'index', repo], { env: { ...process.env, ...WARM } })
      let out = '', err = ''
      c.stdout.on('data', (b) => { out += b }); c.stderr.on('data', (b) => { err += b })
      c.on('close', (code) => resolve({ code, out, err }))
    })
    for (let round = 0; round < 2; round++) {
      for (const r of repos) fs.appendFileSync(path.join(r, sources(r)[0]!), `\nexport const round${round} = ${round}\n`)
      const results = await Promise.all(repos.map(run))
      for (const [i, r] of results.entries()) {
        expect(r.code, r.err).toBe(0)
        for (const m of r.err.matchAll(/"msg":"warm adapter started".*"pid":(\d+)/g)) started.add(Number(m[1]))
        expect(r.err).toContain(round ? '"warm adapter connected"' : '"warm adapter started"')
        const cold = fresh(repos[i]!)
        expect(snapshotOf(r.out)).toBe(snapshotOf(cli(['--data-dir', cold, 'index', repos[i]!]).stdout))
      }
    }
  }, 600_000)
})
