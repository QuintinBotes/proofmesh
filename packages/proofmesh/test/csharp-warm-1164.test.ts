import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #1164: with --warm the C# adapter, like the TypeScript one (#625), outlives the index as a warm process per repository and data directory.
// It keeps the parsed trees, reference assemblies and compilations, and the next index replaces only the trees of the files whose text
// changed; a change to a file that shapes the projects drops all of it (adapters/csharp/test/WarmCacheTests.cs). A warm index must seal
// what a cold index of the same tree seals. FR11400 to FR11404 are the trace; FR11405 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-warm-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
/** A warm index, how it reached each warm adapter (connected to a warm process or started one), and the processes it started. */
const warmIndex = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  const how: Record<string, string> = {}, pids: Record<string, number> = {}
  for (const m of r.stderr.matchAll(/"msg":"warm adapter (started|connected)".*?"entry":"([^"]+)"(?:,"pid":(\d+))?/g)) {
    const adapter = m[2]!.endsWith('.dll') ? 'csharp' : 'typescript'
    how[adapter] = m[1]!
    if (m[3]) started.add(pids[adapter] = Number(m[3]))
  }
  if (r.stderr.includes('warm adapter failed')) how.failed = 'cold'
  return { id: snapshotOf(r.stdout), how, pids }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes the tree warm and cold and checks both seal the same snapshot; how the warm index reached the adapters. */
const same = (warm: string, repo: string) => {
  const w = warmIndex(warm, repo), cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout)
  expect(w.id).toBe(c)
  expect(dump(warm, w.id)).toBe(dump(cold, c))
  return w.how
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

describe('#1164 a warm C# adapter seals what a cold one seals', () => {
  it('FR11400 FR11401 FR11402 edits, an added and a deleted file, project file changes and a Razor file', () => {
    const repo = tmpDir('pm-cs-warm-repo-')
    fs.cpSync(fixtureRepo('cs-frameworks'), repo, { recursive: true })
    const warm = fresh(repo)
    expect(same(warm, repo)).toEqual({ csharp: 'started' })
    // A body edit in a project others reference; another edit of the same file; the edit reverted.
    const services = path.join(repo, 'src/Shop.Application/Services.cs'), was = fs.readFileSync(services, 'utf8')
    fs.appendFileSync(services, '\npublic class WarmEdited { public int Run() => new Pricing(null!).GetHashCode(); }\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    fs.appendFileSync(services, '\npublic class WarmEditedAgain { public string Show(IClock c) => c.ToString()!; }\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    fs.writeFileSync(services, was)
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    // An added file that calls into a referenced project; then it and another file of the project deleted.
    write(repo, 'src/Shop.Api/WarmAdded.cs', 'namespace Shop.Api;\npublic class WarmAdded { public object Make() => new Shop.Application.SystemClock(); }\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    fs.rmSync(path.join(repo, 'src/Shop.Api/WarmAdded.cs'))
    fs.rmSync(path.join(repo, 'src/Shop.Api/Decoys.cs'))
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    // A project file that defines a symbol a file reads under #if, then a Directory.Build.props change: the kept state is dropped.
    write(repo, 'src/Shop.Application/Flags.cs', 'namespace Shop.Application;\n#if WARM_FLAG\npublic class OnlyWithFlag { }\n#endif\npublic class Always { }\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    const csproj = path.join(repo, 'src/Shop.Application/Shop.Application.csproj')
    fs.writeFileSync(csproj, fs.readFileSync(csproj, 'utf8').replace('<ItemGroup>', '<PropertyGroup><DefineConstants>WARM_FLAG</DefineConstants></PropertyGroup>\n  <ItemGroup>'))
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    fs.appendFileSync(path.join(repo, 'Directory.Build.props'), '\n<!-- changed -->\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
    // A Razor file added: the file set changed in a way that is not a .cs file.
    write(repo, 'src/Shop.Api/Pages/Warm.razor', '@code { public int Count() => 1; }\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected' })
  }, 600_000)

  it('FR11403 FR11404 a repository keeps a warm process per adapter, and a killed warm C# process is replaced', async () => {
    const repo = tmpDir('pm-cs-warm-repo-')
    fs.cpSync(fixtureRepo('cs-frameworks'), repo, { recursive: true })
    write(repo, 'web/tsconfig.json', '{ "compilerOptions": { "strict": true } }\n')
    write(repo, 'web/a.ts', 'export const a = () => 1\n')
    const warm = fresh(repo)
    const first = warmIndex(warm, repo)
    expect(first.how).toEqual({ csharp: 'started', typescript: 'started' })
    // Starting the C# process did not ask the TypeScript one to leave: the next index connects to both.
    fs.appendFileSync(path.join(repo, 'web/a.ts'), 'export const b = 2\n')
    fs.appendFileSync(path.join(repo, 'src/Shop.Api/Controllers.cs'), '\n// edited\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected', typescript: 'connected' })
    // Killed between indexes: the next index starts another C# process, and seals what a cold one seals.
    const pid = first.pids.csharp!
    expect(alive(pid)).toBe(true)
    process.kill(-pid, 'SIGKILL')
    for (const until = Date.now() + 5000; alive(pid) && Date.now() < until;) await new Promise((r) => setTimeout(r, 100))
    fs.appendFileSync(path.join(repo, 'src/Shop.Api/Controllers.cs'), '\n// after the kill\n')
    const restarted = warmIndex(warm, repo)
    expect(restarted.how).toEqual({ csharp: 'started', typescript: 'connected' })
    // Held by another connection: the index starts the adapter cold and still seals what a cold index seals.
    const sockets = `/tmp/proofmesh-${process.getuid!()}`
    const sock = fs.readdirSync(sockets).filter((f) => f.endsWith('.sock.pid') && Number(fs.readFileSync(path.join(sockets, f), 'utf8')) === restarted.pids.csharp).map((f) => path.join(sockets, f.slice(0, -4)))[0]!
    const { createConnection } = await import('node:net')
    const holder = createConnection(sock)
    await new Promise((r) => holder.once('connect', r))
    fs.appendFileSync(path.join(repo, 'src/Shop.Api/Controllers.cs'), '\n// while held\n')
    expect(same(warm, repo)).toEqual({ csharp: 'connected', typescript: 'connected', failed: 'cold' })
    holder.destroy()
    // Idle past PROOFMESH_WARM_IDLE_MS, it leaves; over PROOFMESH_WARM_MAX_MB once an index ends, it leaves too.
    for (const env of [{ PROOFMESH_WARM_IDLE_MS: '300' }, { PROOFMESH_WARM_MAX_MB: '1' }] as Array<Record<string, string>>) {
      fs.appendFileSync(path.join(repo, 'src/Shop.Api/Controllers.cs'), '\n// before the idle check\n')
      const r = cli(['--data-dir', warm, 'index', repo], { ...WARM, ...env })
      expect(r.status, r.stderr).toBe(0)
      const leaving = [...r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll","pid":(\d+)/g)].map((m) => Number(m[1]))
      leaving.forEach((p) => started.add(p))
      expect(leaving.length).toBe(1)
      for (const until = Date.now() + 15_000; alive(leaving[0]!) && Date.now() < until;) await new Promise((r) => setTimeout(r, 100))
      expect(alive(leaving[0]!)).toBe(false)
    }
  }, 600_000)
})
