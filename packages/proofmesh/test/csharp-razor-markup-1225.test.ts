import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1225: a Razor view whose generated C# has a syntax error (an `@using (...) { }` block whose markup is read as C#) counted its file's bytes
// as its compilation input, so a markup-only edit re-keyed every file of its project and a warm index built whole. It now counts the
// generated C#, which markup the generator leaves out does not change; an edit that does change it names the file. FR11860 to FR11862 are the trace.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-markup-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns why the warm index built whole, if it did. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(w).toBe(c)
  expect(dump(warm, w)).toBe(dump(cold, c))
  return /snapshot built whole: (.*)/.exec(r.stdout)?.[1]
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const VIEW = 'src/Web/Views/Home/Index.cshtml'
const view = (inside: string) => `<h1>Home</h1>\n@using (Html.BeginForm()) {\n    @Html.AntiForgeryToken()\n    ${inside}\n}\n`

describe('#1225 a markup-only edit to a Razor view patches a warm C# index', () => {
  it('FR11860 FR11861 FR11862 markup outside the generated C# patches; markup the generator reads as C# names the view', () => {
    const repo = tmpDir('pm-cs-markup-repo-')
    write(repo, 'src/Web/Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'src/Web/Controllers/HomeController.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace Web.Controllers;\npublic class HomeController : Controller { public IActionResult Index() => View(); }\n')
    write(repo, VIEW, view('<input name="q" />'))
    const warm = fresh(repo)
    same(warm, repo)
    // FR11860 FR11861 markup appended after the block is in no generated C#: only the view is analysed again, as a cold index seals it.
    fs.appendFileSync(path.join(repo, VIEW), '<!-- note -->\n')
    expect(same(warm, repo)).toBeUndefined()
    // FR11862 markup inside the block is copied into the generated class, which other files of the project read: the reason names the view.
    write(repo, VIEW, view('<input name="query" />') + '<!-- note -->\n')
    expect(same(warm, repo)).toMatch(/^csharp compilation inputs changed for src\/Web\/Controllers\/HomeController\.cs: src\/Web\/Views\/Home\/Index\.cshtml changed what other files read of it \(unit src\/Web\/Web\.csproj\)$/)
  }, 600_000)
})
