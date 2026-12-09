import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CLI, cli, tmpDir } from './helpers.js'

// #1268: the C# unit step walked the declarations that write a left-out file's names once per file, and keyed every file that can bind
// it, so a domain model whose properties are named after their types cost the square of the solution. A file whose names reach past
// 500 names or 500 files now stays in its project's unit, and the step has its own progress stage and debug line.
// #1269: a global using kept a file in its project's unit when any identifier in it matched a name the file is bound through, even in a
// project that cannot see the file. It now matches what the using imports as a whole, and only from a project that sees the file.
// FR12160 to FR12168 are the trace; FR12169 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-1268-')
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
// A thousand-file dump is past cli()'s output buffer.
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

describe('#1268 the C# unit step stays near-linear when properties are named after types', () => {
  it('FR12160 FR12161 FR12162 FR12166 the issue\'s Widget chain keys at most 500 files per left-out file, under its own stage and debug line', () => {
    const n = 1200
    const repo = tmpDir('pm-cs-1268-repo-')
    write(repo, 'Acme.Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n')
    for (let i = 0; i < n; i++) write(repo, `Acme.Core/Widget${i}.cs`, `namespace Acme.Core;\npublic sealed class Widget${i}\n{\n    public int Id { get; init; }\n    public Widget${i + 1}? Widget${i - 1} { get; init; }\n}\n`)
    const warm = fresh(repo)
    const r = same(warm, repo)
    // FR12160 Widget{i} is bound through Widget0 to Widget{i}: before, each of the 1,199 files that can leave was keyed into every file
    // that names one of those, about 720,000 keys in all; past 500 names a file now stays in.
    const [, left, keyed, keys, ms] = /"message":"units: (\d+) files left out of their projects' units, (\d+) files keyed by them \((\d+) keys\), in (\d+) ms"/.exec(r.stderr)!.map(Number)
    expect(left).toBeLessThanOrEqual(500)
    expect(keyed).toBeLessThanOrEqual(501)
    expect(keys).toBeLessThanOrEqual(500 * 500)
    expect(ms).toBeLessThan(60_000)
    // FR12161 the step has its own stage, so its time is not charged to the framework rules.
    const timed = cli(['--data-dir', fresh(repo), 'index', repo, '--timings'])
    expect(timed.stdout).toMatch(/initialize csharp: units \d+/)
    // FR12166 a file read again that stays in says why; the warm index seals what a cold one seals.
    edit(repo, 'Acme.Core/Widget1100.cs', '{ get; init; }', '{ get; init; } // edited')
    expect(same(warm, repo).stays).toEqual(['Acme.Core/Widget1100.cs stays in its project\'s unit: a file binds it through more than 500 names'])
  }, 600_000)

  it('FR12167 FR12292 a file that more than 500 files can bind stays in and says so, naming the member most of them bind it through', () => {
    const repo = tmpDir('pm-cs-1268-money-')
    write(repo, 'Acme.Core/Acme.Core.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'Acme.Core/Money.cs', 'namespace Acme.Core;\npublic sealed class Money { public int Cents() => 1; }\n')
    // A file binds Money through Catalog.Price; 501 files read Price.
    write(repo, 'Acme.Core/Catalog.cs', 'namespace Acme.Core;\npublic sealed class Catalog { public Money Price => new(); }\n')
    for (let i = 0; i < 501; i++) write(repo, `Acme.Core/Use${i}.cs`, `namespace Acme.Core;\npublic sealed class Use${i} { public int M(Catalog c) => c.Price.Cents() + ${i}; }\n`)
    const warm = fresh(repo)
    same(warm, repo)
    edit(repo, 'Acme.Core/Money.cs', '=> 1;', '=> 2;')
    expect(same(warm, repo).stays).toEqual(['Acme.Core/Money.cs stays in its project\'s unit: more than 500 files can bind it via Catalog.Price'])
  }, 600_000)
})

const MAPPER = 'Acme.Ledger/Workers/InvoiceMapper.cs'
const GATEWAY = 'Acme.Ledger/Workers/InvoiceGateway.cs'
/** The issue's repro: Acme.Ledger, and Acme.Other.Tests, which does not reference it, with a global using. 34 files. */
const ledger = () => {
  const repo = tmpDir('pm-cs-1269-repo-')
  write(repo, 'Acme.Ledger/Acme.Ledger.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, MAPPER, 'namespace Acme.Ledger.Workers;\npublic sealed class InvoiceMapper { public int Map() { return 1; } }\n')
  // A member named like a namespace segment.
  write(repo, GATEWAY, 'namespace Acme.Ledger.Workers;\npublic sealed class InvoiceGateway\n{\n    private readonly InvoiceMapper _mapper = new();\n    public InvoiceMapper Workers => _mapper;\n    public int Run() => _mapper.Map();\n}\n')
  for (let i = 1; i <= 30; i++) write(repo, `Acme.Ledger/Filler${i}.cs`, `namespace Acme.Ledger;\npublic sealed class Filler${i} { public int Value() => ${i}; }\n`)
  write(repo, 'Acme.Other.Tests/Acme.Other.Tests.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
  write(repo, 'Acme.Other.Tests/Usings.cs', 'global using Acme.Other.Workers;\n')
  write(repo, 'Acme.Other.Tests/Workers/Gadget.cs', 'namespace Acme.Other.Workers;\npublic sealed class Gadget { }\n')
  return repo
}
const rename = (repo: string) => { edit(repo, MAPPER, 'Map()', 'MapAll()'); edit(repo, GATEWAY, '_mapper.Map()', '_mapper.MapAll()') }

describe('#1269 a global using keeps a file in its unit only from a project that sees it, by what it imports as a whole', () => {
  it('FR12163 FR12164 FR12168 the issue\'s repro: a rename and a body edit patch, and nothing stays in', () => {
    const repo = ledger()
    const warm = fresh(repo)
    same(warm, repo)
    rename(repo)
    const renamed = same(warm, repo)
    expect(renamed.stays).toEqual([])
    expect(renamed).toMatchObject({ whole: undefined })
    expect(renamed.analysed).toBeLessThanOrEqual(3)
    edit(repo, MAPPER, 'return 1;', 'return 2;')
    expect(same(warm, repo)).toMatchObject({ stays: [], whole: undefined, analysed: 1 })
  }, 600_000)

  it('FR12165 a global using in the file\'s own project that imports a namespace other files declare too does not keep it in', () => {
    const repo = ledger()
    // Its tokens name `Workers`, the member a file binds the mapper through, but it imports the namespace Acme.Ledger.Workers as a whole.
    write(repo, 'Acme.Ledger/Usings.cs', 'global using Acme.Ledger.Workers;\n')
    const warm = fresh(repo)
    same(warm, repo)
    rename(repo)
    const renamed = same(warm, repo)
    expect(renamed.stays).toEqual([])
    expect(renamed).toMatchObject({ whole: undefined })
  }, 600_000)
})
