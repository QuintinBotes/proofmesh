import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, indexedDataDir, tmpDir, tool } from './helpers.js'

// #1282: an empty C# injects answer on an interface carries the accessor note a class does (FR12251), and a Razor view change of line endings
// only does not build the snapshot whole (FR12252). Warm and cold seal the same. FR12253 is the adapter version, FR12255 the traceability entry.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const csproj = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n'
const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1282-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#1282 C# gaps', () => {
  it('FR12251 an empty injects answer on an interface says a service fetched through an accessor is not followed', async () => {
    const repo = tmpDir('pm-cs-1282-repo-')
    write(repo, 'src/Acme.Web/Acme.Web.csproj', csproj)
    write(repo, 'src/Acme.Web/Store.cs', 'namespace Acme.Web;\npublic interface IWidgetStore { int Count(); }\npublic class WidgetStore : IWidgetStore { public int Count() => 1; }\n')
    const { dataDir } = await indexedDataDir(repo)
    const limits = tool(dataDir, 'get_relationships', { types: ['injects'], subject_id: { name: 'IWidgetStore', path: 'src/Acme.Web/Store.cs' }, direction: 'in' }).limitations as string[]
    expect(limits.some((l) => l.includes('a service fetched through an accessor (a property or method on a component) is not followed'))).toBe(true)
  }, 240000)

  it('FR12252 a view whose generated C# has errors, changed from CRLF to LF, does not build the snapshot whole', () => {
    const repo = tmpDir('pm-cs-1282-view-')
    write(repo, 'src/Acme.Web/Acme.Web.csproj', csproj)
    write(repo, 'src/Acme.Web/Widget.cs', 'namespace Acme.Web;\npublic class Widget { public int Size() => 1; }\n')
    for (const n of ['Gadget', 'Gizmo', 'Lever']) write(repo, `src/Acme.Web/${n}.cs`, `namespace Acme.Web;\npublic class ${n} { public int Size() => 1; }\n`)
    const view = 'src/Acme.Web/Views/Home/Index.cshtml'
    write(repo, view, '@{\r\n    var size = ;\r\n}\r\n<div>@size</div>\r\n<p>Acme</p>\r\n')
    const warm = fresh(repo)
    const index = (d: string) => { const r = cli(['--data-dir', d, 'index', repo], WARM); expect(r.status, r.stderr).toBe(0); for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"pid":(\d+)/g)) started.add(Number(m[1])); return r }
    index(warm)
    write(repo, view, '@{\n    var size = ;\n}\n<div>@size</div>\n<p>Acme</p>\n')
    const r = index(warm)
    expect(r.stdout).not.toMatch(/snapshot built whole/)
    const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
    expect(w).toBe(c)
    expect(dump(warm, w)).toBe(dump(cold, c))
  }, 600_000)
})
