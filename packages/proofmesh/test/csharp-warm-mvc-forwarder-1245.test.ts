import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1245 and #1242 with #1206: a view rendered through a base controller's forwarder rests on the forwarder's body, and a view location rests on the
// project's Razor options, so a warm C# adapter reads the calls again when either changes, and seals what a cold index seals. FR11944 and FR11945.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-views-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns how many files the warm adapter's framework stage bound, of how many. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const bound = [...r.stderr.matchAll(/"message":"framework bound in (\d+) of (\d+) files"/g)].map((m) => [Number(m[1]), Number(m[2])])
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { bound: bound[0]!, dump: dump(warm, w) }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

const forwarder = (inner: string) => `using Microsoft.AspNetCore.Mvc;\nnamespace App;\npublic abstract class BaseController : Controller\n{\n  protected ActionResult Show(string name) => ${inner};\n}\n`
const options = (formats: string) => `using Microsoft.AspNetCore.Mvc.Razor;\nusing Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class Startup { public static void Configure(IServiceCollection s) => s.Configure<RazorViewEngineOptions>(o => { ${formats} }); }\n`

/** A web project whose action renders through a base controller's forwarder, with unrelated classes: 10 files. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-views-repo-')
  write(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/App/BaseController.cs', forwarder('View(name)'))
  write(repo, 'src/App/Startup.cs', options(''))
  write(repo, 'src/App/PagesController.cs', 'using Microsoft.AspNetCore.Mvc;\nnamespace App;\npublic sealed class PagesController : BaseController\n{\n  public ActionResult Home() => Show("Home");\n}\n')
  write(repo, 'src/App/Views/Pages/Home.cshtml', '<p>home</p>\n')
  write(repo, 'src/App/Other/Pages/Home.cshtml', '<p>other</p>\n')
  for (const name of ['Widget', 'Gadget', 'Gizmo', 'Sprocket', 'Lever']) write(repo, `src/App/${name}.cs`, `namespace App;\npublic class ${name} { public int Size() => 1; }\n`)
  return repo
}

const RENDERS = /"type":"renders","origin":"framework_adapter","resolution":"resolved"/

describe('#1245 a warm C# adapter reads a forwarder call again when the forwarder changes', () => {
  it('FR11944 only the forwarder changes: its call site is read again and warm equals cold', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo).dump).toMatch(RENDERS)
    write(repo, 'src/App/BaseController.cs', forwarder('View("Gone")'))
    const changed = same(warm, repo)
    expect(changed.bound[0]).toBeLessThan(changed.bound[1]!)
    expect(changed.dump).not.toMatch(RENDERS)
    write(repo, 'src/App/BaseController.cs', forwarder('View(name)'))
    expect(same(warm, repo).dump).toMatch(RENDERS)
  }, 600000)
})

describe('#1242 a warm C# adapter reads a View call again when a view location format changes', () => {
  it('FR11945 only the Razor options change: the view call is read again and warm equals cold', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    same(warm, repo)
    write(repo, 'src/App/Startup.cs', options('o.ViewLocationFormats.Clear();'))
    const cleared = same(warm, repo)
    expect(cleared.bound[0]).toBeLessThan(cleared.bound[1]!)
    expect(cleared.dump).not.toMatch(RENDERS)
    write(repo, 'src/App/Startup.cs', options('o.ViewLocationFormats.Clear(); o.ViewLocationFormats.Add("/Other/{1}/{0}.cshtml");'))
    expect(same(warm, repo).dump).toMatch(RENDERS)
  }, 600000)
})
