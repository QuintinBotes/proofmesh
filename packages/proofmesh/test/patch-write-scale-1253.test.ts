import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #1253: a patch that analysed about a tenth of a large solution again spent longer in its write stages than a whole build. Past a share of
// the patching adapter's files the index now builds whole, reading every other file's facts from the cache; and a warm C# adapter says why a
// file it read again stays in its project's unit. FR12060 to FR12063 are the trace; FR12064 lists them, with the C# adapter at 0.1.52.
const fresh = (repo: string) => {
  const d = tmpDir('pm-1253-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string, env: Record<string, string> = {}) => {
  const r = cli(['--data-dir', d, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug', ...env })
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), whole: /snapshot built whole: (.*)/.exec(r.stdout)?.[1], reused: /reused the facts of (\d+) of (\d+) files/.exec(r.stdout), stderr: r.stderr }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const sameAsClean = (repo: string, d: string, id: string) => {
  const clean = fresh(repo), again = index(clean, repo)
  expect(again.id).toBe(id)
  expect(dump(d, id)).toBe(dump(clean, id))
}

describe('#1253 a patch past a share of its adapter\'s files is built whole', () => {
  it('FR12060 FR12061 FR12063 builds whole from the cache when the share is passed, patches below it, and seals what a clean index seals', () => {
    const repo = tmpDir('pm-1253-repo-')
    fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
    const d = fresh(repo)
    index(d, repo)
    const file = path.join(repo, 'packages/format/src/currency.ts')
    // One file of the fixture's TypeScript files is more than 5% of them: with the least count lowered to one, the index builds whole.
    fs.appendFileSync(file, '\nexport const ONE = 1\n')
    const over = index(d, repo, { PROOFMESH_TEST_PATCH_MIN_FILES: '1' })
    expect(over.patched).toBe(false)
    expect(over.whole).toMatch(/^1 of \d+ files are analysed again, more than the 5% a patch writes faster than a whole build$/)
    // A whole build that reads the other files' facts from the cache.
    expect(Number(over.reused![1])).toBeGreaterThan(0)
    sameAsClean(repo, d, over.id)
    // FR12061 under the least count (100 files by default) the same kind of edit patches; FR12063 its validation and term deletes write a
    // statement per table and one transaction, its log is checkpointed once at the seal, and it seals what a clean index seals.
    fs.appendFileSync(file, '\nexport const TWO = 2\n')
    const under = index(d, repo)
    expect(under.patched).toBe(true)
    sameAsClean(repo, d, under.id)
  }, 300_000)
})

const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
const warmIndex = (d: string, repo: string) => {
  const r = index(d, repo, WARM)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*?"entry":"[^"]+\.dll".*?"pid":(\d+)/g)) started.add(Number(m[1]))
  return [...r.stderr.matchAll(/"message":"([^"]+ stays in its project's unit: [^"]+)"/g)].map((m) => m[1])
}

describe('#1253 a warm C# adapter says why a file it read again stays in its project\'s unit', () => {
  it('FR12062 FR12064 FR12125 names why a file stays in its project\'s unit; a file left out, and a first index, log nothing', () => {
    const repo = tmpDir('pm-1253-cs-')
    write(repo, 'src/Acme.Billing/Acme.Billing.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'src/Acme.Billing/Invoice.cs', 'namespace Acme.Billing;\npublic class Invoice { public int Total() => 1; }\n')
    write(repo, 'src/Acme.Billing/Shop.cs', 'namespace Acme.Billing;\npublic class Shop { public Coupon? Best() => null; public int M(string s) => Widget.Measure(s); }\n')
    const d = fresh(repo)
    // A first warm index reads every file: nothing is said of each.
    expect(warmIndex(d, repo)).toEqual([])
    // A type only a method body names is left out of the unit: nothing to say.
    write(repo, 'src/Acme.Billing/Widget.cs', 'namespace Acme.Billing;\npublic static class Widget { public static int Measure(string s) => s.Length; }\n')
    expect(warmIndex(d, repo)).toEqual([])
    // FR12125 a type a signature names is left out too, keyed in the files that can bind it (FR12121): nothing to say.
    write(repo, 'src/Acme.Billing/Coupon.cs', 'namespace Acme.Billing;\npublic class Coupon { public int Off() => 5; }\n')
    expect(warmIndex(d, repo)).toEqual([])
    // FR12125 a type a global using names stays in: the line names the name and the using's file.
    write(repo, 'src/Acme.Billing/Rates.cs', 'namespace Acme.Billing;\npublic static class Rates { public static int Vat => 21; }\n')
    write(repo, 'src/Acme.Billing/Usings.cs', 'global using static Acme.Billing.Rates;\n')
    expect(warmIndex(d, repo)).toEqual(['src/Acme.Billing/Rates.cs stays in its project\'s unit: Rates is named by a global using in src/Acme.Billing/Usings.cs', 'src/Acme.Billing/Usings.cs stays in its project\'s unit: it holds an extension method, a global using, an assembly attribute, a top-level statement or a syntax error, which other files read without writing a name'])
  }, 600_000)
})
