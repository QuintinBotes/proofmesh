import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CLI, cli, tmpDir } from './helpers.js'

// #1290: renaming an interface member keyed every file that can reach the interface's type, so every file naming Workshop, whose Gadgets
// property is of the interface's type, was a reader of it: under 500 such files the patch passed the 10% whole-build share, past 500 the
// interface stayed in its project's unit. A file reaches the interface's members only through names it writes, so a file is keyed by the
// interface's surface without the members it cannot bind, and one that writes only Workshop is no reader. FR12290 to FR12293 are the trace; FR12294 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1290-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const edit = (repo: string, p: string, from: string, to: string) => {
  const text = fs.readFileSync(path.join(repo, p), 'utf8')
  expect(text).toContain(from)
  fs.writeFileSync(path.join(repo, p), text.replace(from, to))
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = spawnSync(process.execPath, [CLI, '--data-dir', d, 'debug', 'dump', '--normalized', id], { encoding: 'utf8', maxBuffer: 1 << 30 }); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm, checks a cold index seals the same, and returns the `stays in` lines, how many files were analysed again and why the snapshot was built whole. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const reuse = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { stays: [...r.stderr.matchAll(/"message":"([^"]+ stays in its project's unit: [^"]+)"/g)].map((m) => m[1]), analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : 'all', whole: /snapshot built whole: (.*)/.exec(r.stdout)?.[1] }
}

const SERVICE = 'Acme.Core/IGadgetService.cs', IMPL = 'Acme.Core/GadgetService.cs', CALLER = 'Acme.App/Caller.cs'
/** The issue's repro: Acme.App references Acme.Core; N holders each name `holds` (Workshop, which exposes the interface, or Client, which it uses). */
const repoWith = (n: number, holds: 'Workshop' | 'Client') => {
  const repo = tmpDir('pm-cs-1290-repo-')
  const csproj = (refs: string) => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup>${refs}</Project>\n`
  write(repo, 'Acme.Core/Acme.Core.csproj', csproj(''))
  write(repo, 'Acme.Core/Client.cs', 'namespace Acme.Core;\npublic sealed class Client { public int Id { get; init; } }\n')
  write(repo, SERVICE, 'namespace Acme.Core;\npublic interface IGadgetService { int Count(Client client); }\n')
  write(repo, IMPL, 'namespace Acme.Core;\npublic sealed class GadgetService : IGadgetService { public int Count(Client client) => client.Id; }\n')
  write(repo, 'Acme.Core/Workshop.cs', 'namespace Acme.Core;\npublic sealed class Workshop { public IGadgetService? Gadgets { get; init; } }\n')
  write(repo, 'Acme.App/Acme.App.csproj', csproj('<ItemGroup><ProjectReference Include="../Acme.Core/Acme.Core.csproj" /></ItemGroup>'))
  write(repo, CALLER, 'using Acme.Core;\nnamespace Acme.App;\npublic sealed class Caller { public int Run(IGadgetService service) => service.Count(new Client()); }\n')
  for (let i = 1; i <= n; i++) write(repo, `Acme.App/Holder${i}.cs`, `using Acme.Core;\nnamespace Acme.App;\npublic sealed class Holder${i} { public ${holds}? Shop { get; init; } }\n`)
  return repo
}
/** Indexes the repro, renames Count to Tally in the interface, its implementation and its caller, and indexes again. */
const rename = (n: number, holds: 'Workshop' | 'Client') => {
  const repo = repoWith(n, holds)
  const warm = fresh(repo)
  same(warm, repo)
  edit(repo, SERVICE, 'int Count(', 'int Tally(')
  edit(repo, IMPL, 'int Count(', 'int Tally(')
  edit(repo, CALLER, 'service.Count(', 'service.Tally(')
  return same(warm, repo)
}

describe('#1290 a C# member rename re-analyses only the files that write the member', () => {
  it('FR12290 FR12291 FR12293 at N = 600 holders of Workshop, renaming an interface member patches, re-analyses only the files involved, and warm equals cold', () => {
    const r = rename(600, 'Workshop')
    expect(r.stays).toEqual([])
    expect(r.whole).toBeUndefined()
    expect(r.analysed).toBeLessThanOrEqual(3)
  }, 900_000)

  it('FR12290 FR12291 FR12293 at N = 400 holders of Workshop, renaming an interface member patches, re-analyses only the files involved, and warm equals cold', () => {
    const r = rename(400, 'Workshop')
    expect(r.stays).toEqual([])
    expect(r.whole).toBeUndefined()
    expect(r.analysed).toBeLessThanOrEqual(3)
  }, 900_000)

  it('FR12290 FR12291 FR12293 FR12294 control: holders of Client, which the interface uses and nothing exposes, patch as before, and warm equals cold', () => {
    const r = rename(600, 'Client')
    expect(r.stays).toEqual([])
    expect(r.whole).toBeUndefined()
    expect(r.analysed).toBeLessThanOrEqual(3)
  }, 900_000)
})
