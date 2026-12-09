import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CLI, cli, tmpDir } from './helpers.js'

// #1282 item 4: the C# unit step ran whole on every warm index, even after a body edit that changes no name. A warm adapter now keeps what
// the step read of each tree and the step's last result with the key of all it read; a body edit that leaves every name, header and
// surface as it was reuses the result and logs `units reused from the last index`, and an edit that changes a name runs the step again,
// reading only the changed trees anew. FR12260 to FR12263 are the trace; FR12264 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const REUSED = '"message":"units reused from the last index"'
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1282-')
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
/** Indexes warm, checks a cold index seals the same snapshot id and normalized dump, and says whether the unit step reused its last result. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { stderr: r.stderr, reused: r.stderr.includes(REUSED), units: /"message":"units: \d+ files left out/.test(r.stderr) }
}

const WIDGET = 'Acme.Core/Widget.cs'
/** Acme.Core with Widget, a Gadget that names it and fillers; Acme.App references Acme.Core and calls Widget in a body. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-1282-repo-')
  write(repo, 'Acme.Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n')
  write(repo, WIDGET, 'namespace Acme.Core;\npublic sealed class Widget { public int Size() { return 1; } }\n')
  write(repo, 'Acme.Core/Gadget.cs', 'namespace Acme.Core;\npublic sealed class Gadget { public Widget? Part { get; init; } }\n')
  for (let i = 1; i <= 10; i++) write(repo, `Acme.Core/Filler${i}.cs`, `namespace Acme.Core;\npublic sealed class Filler${i} { public int Value() => ${i}; }\n`)
  write(repo, 'Acme.App/Acme.App.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup><ItemGroup><ProjectReference Include="../Acme.Core/Acme.Core.csproj" /></ItemGroup></Project>\n')
  write(repo, 'Acme.App/Client.cs', 'namespace Acme.App;\npublic sealed class Client { public int Run() => new Acme.Core.Widget().Size(); }\n')
  return repo
}

describe('#1282 a warm C# body edit reuses the unit step', () => {
  it('FR12260 FR12261 FR12262 FR12263 a body-only edit reuses the units result and a public-member edit runs the step again, each warm index equal to a cold one', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    const first = same(warm, repo)
    expect(first.units).toBe(true)
    expect(first.reused).toBe(false)
    // FR12260 a body edit changes no name, header or surface: the step's last result is reused.
    edit(repo, WIDGET, 'return 1;', 'return 2;')
    const body = same(warm, repo)
    expect(body.reused).toBe(true)
    // FR12261 a public member changes Widget's names: the step runs again, and its result is a cold index's.
    edit(repo, WIDGET, '{ return 2; } }', '{ return 2; } public static int Probe => 1; }')
    const member = same(warm, repo)
    expect(member.reused).toBe(false)
    expect(member.units).toBe(true)
  }, 600_000)
})
