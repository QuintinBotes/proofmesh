import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1261: a public member added to a class ran a warm C# adapter's whole framework stage when a file that names the class held part of a
// partial class ("an edit reaches a split type"), and the patch was refused for a file of the class's project that never names it, since
// the class's file stayed in its project's unit. A split type read again now reads all its parts, and a file whose type another file names
// outside a body is left out of its project's unit: each file that can bind it, by its names or through the declarations that write them,
// is keyed by it and analysed again. Each index seals what a cold index seals. FR12120 to FR12125 are the trace; FR12126 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1261-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns the framework stage's bound files and fallback reason, how many files' facts were analysed again, and why the snapshot was built whole. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const why = /"message":"framework bound in all files: ([^"]+)"/.exec(r.stderr)?.[1]
  const reuse = /reused the facts of (\d+) of (\d+) files/.exec(r.stdout)
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  const text = dump(cold, c)
  expect(dump(warm, w)).toBe(text)
  expect(w).toBe(c)
  return { bound: bound[0], why, analysed: reuse ? Number(reuse[2]) - Number(reuse[1]) : 'all', whole: /snapshot built whole: (.*)/.exec(r.stdout)?.[1], dump: text }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const edit = (repo: string, p: string, from: string, to: string) => {
  const text = fs.readFileSync(path.join(repo, p), 'utf8')
  expect(text).toContain(from)
  fs.writeFileSync(path.join(repo, p), text.replace(from, to))
}

const FILTER = 'Acme.Core/Widgets/WidgetFilter.cs'
/** The issue's repro: Acme.Web references Acme.Core; a partial controller in two files, one of which takes the filter; 20 unrelated classes. 25 files. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-1261-repo-')
  write(repo, 'Acme.Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, FILTER, 'namespace Acme.Core.Widgets;\npublic sealed class WidgetFilter { public int Size { get; init; } public int Scale(object o) => 0; public int Scale(string s) => 1; }\n')
  write(repo, 'Acme.Core/Widgets/WidgetSource.cs', 'namespace Acme.Core.Widgets;\npublic class WidgetSource { public WidgetFilter Next() => new(); }\n')
  for (let i = 1; i <= 20; i++) write(repo, `Acme.Core/Widgets/Filler${i}.cs`, `namespace Acme.Core.Widgets;\npublic class Filler${i} { public int Value() => ${i}; }\n`)
  write(repo, 'Acme.Web/Acme.Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Acme.Core/Acme.Core.csproj" /></ItemGroup></Project>\n')
  write(repo, 'Acme.Web/Api/AcmeApiController.Widgets.cs', 'using Acme.Core.Widgets;\nusing Microsoft.AspNetCore.Mvc;\nnamespace Acme.Web.Api;\npublic sealed partial class AcmeApiController : Controller\n{ [HttpPost("widgets")] public IActionResult Widgets(WidgetFilter filter) => Ok(filter.Size); }\n')
  write(repo, 'Acme.Web/Api/AcmeApiController.Orders.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace Acme.Web.Api;\npublic sealed partial class AcmeApiController { [HttpGet("orders")] public IActionResult Orders() => Ok(0); }\n')
  // Never names WidgetFilter: it reaches the filter through WidgetSource.Next.
  write(repo, 'Acme.Web/Api/Caller.cs', 'namespace Acme.Web.Api;\npublic class Caller { public int Go(Acme.Core.Widgets.WidgetSource s) => s.Next().Scale(5); }\n')
  return repo
}

describe('#1261 a public member added to a class a partial class names reads only its readers and patches', () => {
  it('FR12120 FR12121 FR12122 the repro binds the edited file and both parts, patches, and seals what a cold index seals', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo).bound).toEqual([25, 25])
    // A body edit in an unrelated class: one file.
    edit(repo, 'Acme.Core/Widgets/Filler3.cs', '=> 3;', '=> 3 + 1;')
    expect(same(warm, repo)).toMatchObject({ bound: [1, 25], why: undefined, analysed: 1, whole: undefined })
    // FR12120 FR12121 FR12122 the issue's edit: the filter's file, WidgetSource.cs, whose signature names it, and both parts of the
    // controller are bound, not every file; the snapshot is patched, and only the files that can bind the filter are analysed again (those
    // four and Caller.cs, which reaches it through WidgetSource.Next). Since #1290 a file that never writes Probe is keyed by the filter's
    // surface without it, so only the filter and the controller part that takes it (a part of a split type reads it whole) are analysed again.
    edit(repo, FILTER, 'public int Size', 'public static int Probe => 1; public int Size')
    expect(same(warm, repo)).toMatchObject({ bound: [4, 25], why: undefined, whole: undefined, analysed: 2 })
  }, 600_000)

  it('FR12123 a member renamed that a partial part uses reaches that part', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    same(warm, repo)
    // The part's `filter.Size` no longer resolves: the part is read again, with its sibling, and analysed again. WidgetSource.cs and
    // Caller.cs write neither Size nor Width, so they are not (#1290).
    edit(repo, FILTER, 'public int Size', 'public int Width')
    const renamed = same(warm, repo)
    expect(renamed).toMatchObject({ bound: [4, 25], why: undefined, whole: undefined, analysed: 2 })
    expect(renamed.dump).toMatch(/WidgetFilter\.Width/)
    expect(renamed.dump).not.toMatch(/WidgetFilter\.Size/)
  }, 600_000)

  it('FR12124 a new overload rebinds a call in a file that never names the class, which is analysed again', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    const before = same(warm, repo)
    expect(before.dump).not.toMatch(/int Scale\(int n\)/)
    // Caller's `Scale(5)` now binds Scale(int): Caller is analysed again through WidgetSource.Next, and Filler1 is not. WidgetSource.cs,
    // which never writes Scale, is not either (#1290): the filter, Caller.cs and the controller part that takes the filter are.
    edit(repo, FILTER, 'public int Scale(string s) => 1;', 'public int Scale(string s) => 1; public int Scale(int n) => n;')
    const overload = same(warm, repo)
    expect(overload).toMatchObject({ why: undefined, whole: undefined, analysed: 3 })
    expect(overload.dump).toMatch(/int Scale\(int n\)/)
  }, 600_000)
})
