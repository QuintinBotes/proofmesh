import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CLI, cli, tmpDir } from './helpers.js'

// #1281: #1274 stopped the C# unit step's walk through a left-out file's names at 500 names, so a file bound through a long chain of
// names written in one file stayed in its project's unit, and a public-member edit to it built the snapshot whole. The walk now stops
// only once more than 500 other files that can see the file write one of its names (each of them can bind it, so the bound on readers
// keeps it in anyway): the answer is the uncapped walk's, and the step stays near-linear. FR12230 to FR12233 are the trace; FR12234 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1281-')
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
  return { stderr: r.stderr, stdout: r.stdout, stays: [...r.stderr.matchAll(/"message":"([^"]+ stays in its project's unit: [^"]+)"/g)].map((m) => m[1]), analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : 'all', whole: /snapshot built whole: (.*)/.exec(r.stdout)?.[1] }
}

const N = 600
const GADGET = 'Acme.Core/Gadget.cs'
/** The issue's repro: Acme.Core with Gadget, a chain of N Widget types in one file and fillers; Acme.App references Acme.Core and uses nothing from it. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-1281-repo-')
  write(repo, 'Acme.Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n')
  write(repo, GADGET, 'namespace Acme.Core;\npublic sealed class Gadget { public int Id { get; init; } }\n')
  const chain = ['namespace Acme.Core;', `public sealed class Widget${N} { public Gadget? Widget${N - 1} { get; init; } }`]
  for (let i = 1; i < N; i++) chain.push(`public sealed class Widget${i} { public Widget${i + 1}? Widget${i - 1} { get; init; } }`)
  write(repo, 'Acme.Core/Chain.cs', `${chain.join('\n')}\n`)
  for (let i = 1; i <= 30; i++) write(repo, `Acme.Core/Filler${i}.cs`, `namespace Acme.Core;\npublic sealed class Filler${i} { public int Value() => ${i}; }\n`)
  write(repo, 'Acme.App/Acme.App.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup><ItemGroup><ProjectReference Include="../Acme.Core/Acme.Core.csproj" /></ItemGroup></Project>\n')
  for (let i = 1; i <= 30; i++) write(repo, `Acme.App/Client${i}.cs`, `namespace Acme.App;\npublic sealed class Client${i} { public int Value() => ${i}; }\n`)
  return repo
}

describe('#1281 past 500 names a C# public-member edit still patches', () => {
  it('FR12230 FR12231 FR12232 the issue\'s repro at N = 600: a public member added to Gadget patches, warm equals cold, and the unit step stays fast', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    const first = same(warm, repo)
    // FR12232 the unit step stays near-linear, as in #1268.
    const [, , , , ms] = /"message":"units: (\d+) files left out of their projects' units, (\d+) files keyed by them \((\d+) keys\), in (\d+) ms"/.exec(first.stderr)!.map(Number)
    expect(ms).toBeLessThan(60_000)
    // FR12230 FR12231 Gadget is bound through about 1,200 names, all written in Chain.cs: it leaves its unit, and only Chain.cs is keyed by it.
    edit(repo, GADGET, '{ get; init; } }', '{ get; init; } public static int Probe => 1; }')
    const r = same(warm, repo)
    expect(r.stays).toEqual([])
    expect(r.whole).toBeUndefined()
    expect(r.analysed).toBeLessThanOrEqual(3)
  }, 600_000)
})
