import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #687: a connected warm TypeScript adapter keeps each file's cache unit between indexes and works out again only the units of the files
// that changed and of the files whose closure reaches one; the index still seals what a cold index of the same tree seals. FR11620 to FR11622.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-units-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** The last count the adapter logged for a pass: how many files' parts it worked out, of how many. */
const worked = (stderr: string, what: string) => {
  const all = [...stderr.matchAll(new RegExp(`${what} worked out (\\d+) of (\\d+) files`, 'g'))]
  const m = all[all.length - 1]
  return m ? [Number(m[1]), Number(m[2])] : undefined
}
/** A warm index checked against a cold index of the same tree, with the counts its adapter logged. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*"pid":(\d+)/g)) started.add(Number(m[1]))
  const id = snapshotOf(r.stdout), cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout)
  expect(id).toBe(c)
  expect(dump(warm, id)).toBe(dump(cold, c))
  return { connected: r.stderr.includes('"warm adapter connected"'), units: worked(r.stderr, 'cache units'), declarations: worked(r.stderr, 'declarations') }
}

describe('#687 a warm TypeScript index works out the cache units of the edited files and of those that reach them', () => {
  it('FR11620 FR11621 an edit, a body edit, a renamed export and an added file each work out only the units that can read them', () => {
    const repo = tmpDir('pm-units-repo-')
    const write = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    write('package.json', '{"name":"units","version":"1.0.0"}\n')
    write('src/a.ts', 'export function alpha(n: number): number { return n + 1 }\n')
    write('src/b.ts', "import { alpha } from './a'\nexport const beta = (): number => alpha(1)\n")
    write('src/c.ts', "import { beta } from './b'\nexport function gamma(): number { return beta() }\n")
    write('src/d.ts', 'export function delta(s: string): string { return s }\n')
    write('src/e.ts', "import { delta } from './d'\nexport const epsilon = delta('e')\n")
    write('src/f.ts', 'export class Zeta { run(): number { return 6 } }\n')
    const warm = fresh(repo)
    expect(same(warm, repo).connected).toBe(false)
    // An export appended to a: a, and b and c whose closures hold it; d, e and f keep theirs. Only a's declarations change.
    fs.appendFileSync(path.join(repo, 'src/a.ts'), 'export function appended(): string { return "x" }\n')
    expect(same(warm, repo)).toEqual({ connected: true, units: [3, 6], declarations: [1, 6] })
    // A body edit in f: f alone.
    write('src/f.ts', 'export class Zeta { run(): number { return 7 } }\n')
    expect(same(warm, repo)).toEqual({ connected: true, units: [1, 6], declarations: [1, 6] })
    // d's export renamed, and e with it: d and e.
    write('src/d.ts', 'export function delta2(s: string): string { return s }\n')
    write('src/e.ts', "import { delta2 } from './d'\nexport const epsilon = delta2('e')\n")
    expect(same(warm, repo)).toEqual({ connected: true, units: [2, 6], declarations: [2, 6] })
    // An added file importing a: only its own unit.
    write('src/g.ts', "import { appended } from './a'\nexport const eta = appended()\n")
    expect(same(warm, repo)).toEqual({ connected: true, units: [1, 7], declarations: [1, 7] })
    // The file removed again: no root reaches it, so no unit is worked out.
    fs.rmSync(path.join(repo, 'src/g.ts'))
    expect(same(warm, repo)).toEqual({ connected: true, units: [0, 6], declarations: [0, 6] })
  }, 600_000)

  it('FR11620 the units worked out again after routes add sites are compared with the same pass of the last index', () => {
    const repo = tmpDir('pm-units-repo-')
    fs.cpSync(fixtureRepo('ts-routes'), repo, { recursive: true })
    const warm = fresh(repo)
    expect(same(warm, repo).connected).toBe(false)
    // A function appended to a file no other file imports: each pass of the connected index works out that file's unit alone. Before, the
    // first pass was compared with the last index's second, whose route sites it does not yet read, and worked out every file reaching one.
    fs.appendFileSync(path.join(repo, 'src/decoys.ts'), '\nexport function appendedDecoy(): number { return 1 }\n')
    const r = cli(['--data-dir', warm, 'index', repo], WARM)
    expect(r.status, r.stderr).toBe(0)
    const passes = [...r.stderr.matchAll(/cache units worked out (\d+) of (\d+) files/g)].map((m) => Number(m[1]))
    expect(passes.length).toBe(2)
    expect(passes).toEqual([1, 1])
  }, 600_000)
})
