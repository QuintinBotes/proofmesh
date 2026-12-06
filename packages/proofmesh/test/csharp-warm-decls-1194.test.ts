import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1194: a connected warm C# adapter keeps its declaration index and reads the declarations of only the trees that changed or were added;
// the declarations of a changed or deleted file go with its old tree. It seals what a cold index seals. FR11530 to FR11534 are the trace; FR11535 lists them.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-cs-decls-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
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
  return read[0]
}
const write = (repo: string, p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }

describe('#1194 a warm C# adapter reads the declarations of changed files only', () => {
  it('FR11530 FR11531 FR11532 FR11533 FR11534 an edit, an added file, a deleted file, a renamed type others use, and a partial type', () => {
    const repo = tmpDir('pm-cs-decls-repo-')
    write(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n')
    write(repo, 'src/App/Widget.cs', 'namespace App;\npublic class Widget { public int Size() => 1; }\n')
    write(repo, 'src/App/Shop.cs', 'namespace App;\npublic class Shop { public int Total(Widget w) => w.Size() + 1; }\n')
    write(repo, 'src/App/Till.cs', 'namespace App;\npublic class Till { public Widget Make() => new Widget(); }\n')
    write(repo, 'src/App/Parts.cs', 'namespace App;\npublic partial class Parts { public int One() => 1; }\n')
    write(repo, 'src/App/Parts.More.cs', 'namespace App;\npublic partial class Parts { public int Two() => One() + 1; }\n')
    const warm = fresh(repo)
    expect(same(warm, repo)).toEqual([5, 5])
    expect(started.size).toBe(1)
    // FR11530 a body edit: only the edited file's declarations are read again.
    fs.appendFileSync(path.join(repo, 'src/App/Shop.cs'), 'public class Counter { public int Count(Widget w) => w.Size(); }\n')
    expect(same(warm, repo)).toEqual([1, 5])
    // FR11531 an added file, then it deleted.
    write(repo, 'src/App/Added.cs', 'namespace App;\npublic class Added { public Widget Get() => new Till().Make(); }\n')
    expect(same(warm, repo)).toEqual([1, 6])
    fs.rmSync(path.join(repo, 'src/App/Added.cs'))
    expect(same(warm, repo)).toEqual([0, 5])
    // FR11532 a type two other files use, renamed: the other files' facts change, their declarations do not.
    write(repo, 'src/App/Widget.cs', 'namespace App;\npublic class Gadget { public int Size() => 1; }\n')
    expect(same(warm, repo)).toEqual([1, 5])
    // FR11533 a part of a type declared in two files: every declaration is read again.
    fs.appendFileSync(path.join(repo, 'src/App/Parts.cs'), 'public partial class Parts { public int Three() => 3; }\n')
    expect(same(warm, repo)).toEqual([5, 5])
  }, 600_000)
})
