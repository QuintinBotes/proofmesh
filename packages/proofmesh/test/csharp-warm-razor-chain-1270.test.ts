import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1270: an edit that reaches a Razor view through a req key, through a file read because it writes a name the edit changed, ran a warm
// C# framework stage whole; FR12220 named the chain in that reason. The view is unchanged, so since part 2 (FR12240) it is read again under
// the key instead, and the debug log names the key. Each index seals what a cold index seals. FR12220 is the trace; FR12221 lists it.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1270-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** Indexes warm and cold, checks both seal the same, and returns the framework stage's fallback reason and the files it also bound. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  const why = /"message":"framework bound in all files: ([^"]+)"/.exec(r.stderr)?.[1]
  const also = [...r.stderr.matchAll(/"message":"framework also bound ([^"]+)"/g)].map((m) => m[1]!)
  const cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout), w = snapshotOf(r.stdout)
  expect(dump(warm, w)).toBe(dump(cold, c))
  expect(w).toBe(c)
  return { why, also }
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const plain = (name: string) => `namespace Acme.Web;\npublic class ${name} { public int Size() => 1; }\n`

/** Acme.Web: a typed executor and its query and handler, Widget, Pager (which names Widget and runs the query), a view that runs the query, and plain classes. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-1270-repo-')
  write(repo, 'src/Acme.Web/Acme.Web.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n')
  write(repo, 'src/Acme.Web/Contracts.cs', 'namespace Acme.Web;\npublic interface IQuery<T> { }\npublic interface IQueryHandler<TQuery, TResult> { TResult Handle(TQuery query); }\npublic static class Exec { public static int Run(IQuery<int> query) => 0; }\n')
  write(repo, 'src/Acme.Web/Query.cs', 'namespace Acme.Web;\npublic class GetWidgetsQuery : IQuery<int> { }\n')
  write(repo, 'src/Acme.Web/Handler.cs', 'namespace Acme.Web;\npublic class GetWidgetsHandler : IQueryHandler<GetWidgetsQuery, int> { public int Handle(GetWidgetsQuery query) => 1; }\n')
  write(repo, 'src/Acme.Web/Widget.cs', plain('Widget'))
  write(repo, 'src/Acme.Web/Pager.cs', 'namespace Acme.Web;\npublic class Pager { public Widget? Last { get; set; } public int Count() => Exec.Run(new GetWidgetsQuery()); }\n')
  for (const name of ['Gadget', 'Gizmo', 'Sprocket', 'Lever']) write(repo, `src/Acme.Web/${name}.cs`, plain(name))
  write(repo, 'src/Acme.Web/Views/Home/Index.cshtml', '@{ var count = Acme.Web.Exec.Run(new Acme.Web.GetWidgetsQuery()); }\n<div>@count</div>\n')
  return repo
}

describe('#1270 a warm C# framework stage reads an unchanged Razor view a req key brings in again under that key', () => {
  it('FR12220 FR12240 the view a file read for the edited Widget shares a req key with is read again through that key, not the whole stage', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    same(warm, repo)
    // A public method added to Widget: Pager writes Widget, and shares the query's req key with the view, which does not write it.
    write(repo, 'src/Acme.Web/Widget.cs', 'namespace Acme.Web;\npublic class Widget { public int Size() => 1; public int Weight() => 2; }\n')
    const { why, also } = same(warm, repo)
    expect(why).toBeUndefined()
    expect(also).toContainEqual(expect.stringMatching(/^src\/Acme\.Web\/Views\/Home\/Index\.cshtml read again through req \S*GetWidgetsQuery/))
  }, 600_000)
})
