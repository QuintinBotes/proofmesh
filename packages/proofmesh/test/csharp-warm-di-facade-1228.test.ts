import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1228 with #1206: a registration made through a facade rests on the bodies of every wrapper it went through, so a warm C# adapter reads
// its call site again when any of them changes, and seals what a cold index seals. FR11846 is the trace; FR11845 lists it.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-facade-')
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
  return bound[0]
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

const WRAPPERS = 'using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic sealed class AppServices(IServiceCollection inner)\n{\n  public void Scoped<TS, TI>() where TS : class where TI : class, TS => inner.AddScoped<TS, TI>();\n  public void Single<TS, TI>() where TS : class where TI : class, TS => inner.AddSingleton<TS, TI>();\n}\n'
const outer = (inner: string) => `namespace App;\npublic sealed class Facade(AppServices s)\n{\n  public void Pair<TS, TI>() where TS : class where TI : class, TS => s.${inner}<TS, TI>();\n}\n`

/** A web project registering a client through a wrapper of a wrapper, and unrelated classes: 9 C# files. */
const repoWith = () => {
  const repo = tmpDir('pm-cs-facade-repo-')
  write(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'src/App/Wrappers.cs', WRAPPERS)
  write(repo, 'src/App/Facade.cs', outer('Scoped'))
  write(repo, 'src/App/Clients.cs', 'namespace App;\npublic interface IPrice { int Of(); }\npublic sealed class Price : IPrice { public int Of() => 1; }\n')
  write(repo, 'src/App/Startup.cs', 'using Microsoft.Extensions.DependencyInjection;\nnamespace App;\npublic static class Startup { public static void Configure(IServiceCollection services) => new Facade(new AppServices(services)).Pair<IPrice, Price>(); }\n')
  for (const name of ['Widget', 'Gadget', 'Gizmo', 'Sprocket', 'Lever']) write(repo, `src/App/${name}.cs`, `namespace App;\npublic class ${name} { public int Size() => 1; }\n`)
  return repo
}

describe('#1228 a warm C# adapter reads a facade call again when an outer wrapper changes', () => {
  it('FR11846 the outer wrapper switches from a scoped to a singleton inner wrapper: the call site is read again (not the inner wrappers, whose bodies it reads but does not write: #1252) and warm equals cold', () => {
    const repo = repoWith()
    const warm = fresh(repo)
    expect(same(warm, repo)).toEqual([9, 9])
    write(repo, 'src/App/Facade.cs', outer('Single'))
    expect(same(warm, repo)).toEqual([2, 9])
    write(repo, 'src/App/Facade.cs', outer('Scoped'))
    expect(same(warm, repo)).toEqual([2, 9])
  }, 600000)
})
