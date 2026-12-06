import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1198: a warm C# adapter keeps a Razor file's generated tree while its text and imports are the same, so a Razor component with a partial
// code-behind does not force every declaration to be read again on an unrelated edit. It seals what a cold index seals. FR11550 to FR11552 are the trace; FR11553 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-razor-warm-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
let why: string[] = []
/** Indexes warm and cold, checks both seal the same, and returns how many files' declarations the warm adapter read, of how many. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const read = [...r.stderr.matchAll(/"message":"declarations read in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(w).toBe(c)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(read).toHaveLength(1)
  why = [...r.stderr.matchAll(/"message":"declarations read in all files: ([^"]+)"/g)].map((m) => m[1]!)
  return read[0]!
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

describe('#1198 a warm C# adapter keeps an unchanged Razor file', () => {
  it('FR11550 FR11551 FR11552 an unrelated edit beside a Razor component with a code-behind, then edits to the component and its imports', () => {
    const repo = tmpDir('pm-cs-razor-warm-repo-')
    write(repo, 'src/Web/Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Razor"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'src/Web/_Imports.razor', '@using Web.Services\n')
    write(repo, 'src/Web/Services/Clock.cs', 'namespace Web.Services;\npublic class Clock { public int Now() => 1; }\n')
    write(repo, 'src/Web/Services/Other.cs', 'namespace Web.Services;\npublic class Other { public int Value() => 2; }\n')
    write(repo, 'src/Web/Components/Dial.razor', '<p>@Shown()</p>\n@code {\n    private int Shown() => Clock.Now() + Extra();\n}\n')
    write(repo, 'src/Web/Components/Dial.razor.cs', 'using Web.Services;\nnamespace Web.Components;\npublic partial class Dial { private Clock Clock { get; } = new(); private int Extra() => 3; }\n')
    write(repo, 'src/Web/Pages/Home.cshtml', '@page\n<h1>@(new Web.Services.Clock().Now())</h1>\n')
    const warm = fresh(repo)
    const [first, files] = same(warm, repo)
    expect(first).toBe(files)
    expect(started.size).toBe(1)
    // FR11550 an unrelated .cs edit reads that file's declarations only: the Razor trees, unchanged, are kept.
    fs.appendFileSync(path.join(repo, 'src/Web/Services/Other.cs'), 'public class More { public int Get() => new Other().Value(); }\n')
    expect(same(warm, repo)).toEqual([1, files])
    expect(why).toEqual([])
    // FR11551 an edit to the component, whose class is split with its code-behind, reads every declaration again.
    write(repo, 'src/Web/Components/Dial.razor', '<p>@Shown()</p>\n<span>@Extra()</span>\n@code {\n    private int Shown() => Clock.Now() + Extra();\n}\n')
    expect(same(warm, repo)).toEqual([files, files])
    expect(why).toEqual([expect.stringMatching(/^src\/Web\/Components\/Dial\.razor(\.cs)? holds part of .*Web\.Components\.Dial/)])
    // FR11552 an edit to the imports file changes the generated text of the files below it, which are read again.
    write(repo, 'src/Web/_Imports.razor', '@using Web.Services\n@using System.Text\n')
    expect(same(warm, repo)).toEqual([files, files])
  }, 600_000)
})
