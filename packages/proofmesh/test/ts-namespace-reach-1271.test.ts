import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CLI, cli, tmpDir } from './helpers.js'

// #1271: a top-level `import * as NS` or `export * as NS` reads its module whole only where a name read spells NS, past the closure cap too;
// a reach-keyed root that changes is counted in the debug log; and a warm index with no edit keeps every file's reach text.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-1271-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
// A thousand files dump past spawnSync's default 1 MB buffer.
const dump = (d: string, id: string) => { const r = spawnSync(process.execPath, [CLI, '--data-dir', d, 'debug', 'dump', '--normalized', id], { encoding: 'utf8', maxBuffer: 1 << 30 }); expect(r.status, r.stderr).toBe(0); return r.stdout }
/** A warm index checked against a cold index of the same tree: how many files' declarations it worked out, and its debug log. */
const same = (warm: string, repo: string) => {
  const r = cli(['--data-dir', warm, 'index', repo], WARM)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*"pid":(\d+)/g)) started.add(Number(m[1]))
  const id = snapshotOf(r.stdout), cold = fresh(repo), c = snapshotOf(cli(['--data-dir', cold, 'index', repo]).stdout)
  expect(dump(warm, id)).toBe(dump(cold, c))
  expect(id).toBe(c)
  fs.rmSync(cold, { recursive: true, force: true })
  const declarations = [...r.stderr.matchAll(/declarations worked out (\d+) of (\d+) files/g)].at(-1)
  return { declarations: declarations && [Number(declarations[1]), Number(declarations[2])], log: r.stderr }
}

describe('FR12170 to FR12175: TypeScript namespace imports and reach-keyed roots (#1271)', () => {
  it('FR12170 FR12171 FR12172 FR12173 FR12174 an export behind a namespace import works out only the files that read the namespace, past the closure cap', () => {
    const repo = fs.realpathSync(tmpDir('pm-1271-repo-'))
    const write = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    write('package.json', '{"name":"clock","version":"1.0.0"}\n')
    write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler' } }))
    write('clk/a.ts', 'export const tick = (): number => 1\n')
    write('clk/b.ts', 'export const label = (n: number): string => String(n)\n')
    write('clk/index.ts', "export * from './a'\nexport * from './b'\n")
    write('hub/clock.ts', "export * from '../clk'\n")
    write('hub/all.ts', "export * as Clock from '../clk'\nexport const allLabel = 'y'\n")
    write('app/lazy.ts', "import * as Clk from '../hub/clock'\nexport const loadClk = (): typeof Clk => Clk\nexport const lazyLabel = 'x'\n")
    // A chain past the closure cap, so every importer of d1 is keyed by what it reaches.
    for (let k = 1; k <= 1005; k++) write(`deep/d${k}.ts`, k < 1005 ? `import { d${k + 1} } from './d${k + 1}'\nexport const d${k} = (): string => d${k + 1}()\n` : `export const d${k} = (): string => ''\n`)
    for (let n = 1; n <= 40; n++) {
      write(`app/c${n}.ts`, `import { label } from '../hub/clock'\nimport { d1 } from '../deep/d1'\nexport const c${n} = (): string => label(${n}) + d1()\n`)
      write(`app/e${n}.ts`, `import { lazyLabel } from './lazy'\nimport { c${n} } from './c${n}'\nexport const e${n} = (): string => c${n}() + lazyLabel\n`)
      write(`other/z${n}.ts`, `export const z${n} = (): number => ${n}\n`)
    }
    // A namespace a file imports and exports under its own name: g1, past the cap, reads it whole by naming Ticks.
    write('hub/re.ts', "import * as Ticks from '../clk/a'\nexport { Ticks }\nexport const reLabel = 'r'\n")
    write('app/g1.ts', "import { Ticks } from '../hub/re'\nimport { d1 } from '../deep/d1'\nexport const g1 = (): string => String(Ticks.tick()) + d1()\n")
    for (let n = 1; n <= 5; n++) write(`app/f${n}.ts`, `import { allLabel } from '../hub/all'\nimport { d1 } from '../deep/d1'\nexport const f${n} = (): string => allLabel + d1()\n`)
    const warm = fresh(repo)
    same(warm, repo)
    // FR12173: an edit that spells no new name, and then an unrelated export: no other file's reach text changes, so only the edited file
    // is worked out. (An index with no edit at all reuses the snapshot and never reaches the adapter.)
    const quiet = /reach text of \d+ files changed|reach-keyed roots changed/
    fs.appendFileSync(path.join(repo, 'other/z2.ts'), '\n')
    const blank = same(warm, repo)
    expect(blank.declarations).toEqual([1, 1138])
    expect(blank.log).not.toMatch(quiet)
    fs.appendFileSync(path.join(repo, 'other/z1.ts'), 'export const zz = (): number => 0\n')
    const unrelated = same(warm, repo)
    expect(unrelated.declarations).toEqual([1, 1138])
    expect(unrelated.log).not.toMatch(quiet)
    // FR12170, FR12171: the edited file, lazy.ts (whose loadClk spells Clk), all.ts and re.ts (which read their namespaces whole as their
    // own) and g1.ts (which names Ticks); not the 40 e files that name only lazyLabel, nor the 5 f files that name only allLabel, though
    // all of them are keyed by what they reach.
    fs.appendFileSync(path.join(repo, 'clk/a.ts'), 'export function probe(): number { return 1 }\n')
    const behind = same(warm, repo)
    expect(behind.declarations).toEqual([5, 1138])
    expect(behind.log).not.toMatch(/reach text of/)
    // FR12172: g1 is the one root past the cap whose key changed, through the namespace re.ts reads whole.
    expect(behind.log).toMatch(/1 reach-keyed roots changed, first app\/g1\.ts: hub\/re\.ts reads clk\/a\.ts whole/)
    // FR12174: a file past the cap that names loadClk: the other files' texts now read more, which the debug line names.
    write('other/user.ts', "import { loadClk } from '../app/lazy'\nimport { d1 } from '../deep/d1'\nexport const user = (): number => loadClk().tick() + d1().length\n")
    expect(same(warm, repo).log).toMatch(/reach text of \d+ files changed with no change to a file they read whole, \S+ first: which of its declarations other files name/)
    // FR12172: lazy.ts now reads Clk whole for every file that reaches it, and the debug line counts those reach-keyed roots.
    fs.appendFileSync(path.join(repo, 'clk/b.ts'), 'export const probe2 = (): number => 2\n')
    const read = same(warm, repo)
    expect(read.declarations).toEqual([44, 1139])
    expect(read.log).toMatch(/41 reach-keyed roots changed, first app\/e1\.ts(, \S+)*: app\/lazy\.ts reads clk\/b\.ts whole/)
    // FR12250, FR12254 (warm and cold seal the same, checked by same): edits to two modules with different roots in one index print the reach-keyed line once, not once for each.
    fs.appendFileSync(path.join(repo, 'clk/a.ts'), 'export const probe3 = (): number => 3\n')
    fs.appendFileSync(path.join(repo, 'clk/b.ts'), 'export const probe4 = (): number => 4\n')
    expect(same(warm, repo).log.match(/reach-keyed roots changed/g)).toHaveLength(1)
    fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(warm, { recursive: true, force: true })
  }, 600000)
})
