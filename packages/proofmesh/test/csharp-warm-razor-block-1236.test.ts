import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1236: markup that starts a line inside a Razor C# block (`@using (...) { }`) is markup, not C#, so the view's generated C# parses and a
// markup-only edit in the block patches a warm index. FR11880 to FR11882 are the trace; FR11883 lists them (FR11881 is the C# unit test's).
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-razor-block-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const view = (label: string) => `@{ ViewData["Title"] = "Contact"; }\n<h1>@ViewData["Title"]</h1>\n@using (Html.BeginForm())\n{\n    @Html.AntiForgeryToken()\n    <input type="text" name="Name" />\n    <button type="submit">${label}</button>\n}\n`

describe('#1236 markup inside a Razor code block', () => {
  it('FR11880 FR11882 a markup-only edit inside @using (...) { } patches a warm index and seals what a cold index seals', () => {
    const repo = tmpDir('pm-cs-razor-block-repo-')
    write(repo, 'src/Web/Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'src/Web/Controllers/HomeController.cs', 'namespace Web.Controllers;\npublic class HomeController : Microsoft.AspNetCore.Mvc.Controller { public Microsoft.AspNetCore.Mvc.IActionResult Contact() => View(); }\n')
    write(repo, 'src/Web/Views/Home/Contact.cshtml', view('Send'))
    const warm = fresh(repo)
    const first = cli(['--data-dir', warm, 'index', repo], WARM)
    expect(first.status, first.stderr).toBe(0)
    for (const m of first.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
    write(repo, 'src/Web/Views/Home/Contact.cshtml', view('Submit'))
    const r = cli(['--data-dir', warm, 'index', repo], WARM)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toContain('patching snapshot')
    expect(r.stderr).not.toContain('snapshot not patched')
    const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
    expect(w).toBe(c)
    expect(dump(warm, w)).toBe(dump(cold, c))
  }, 600_000)
})
