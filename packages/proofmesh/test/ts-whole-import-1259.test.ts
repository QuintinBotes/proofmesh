import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1259: a file that imports a barrel whole inside a declaration (`const loadTime = () => import('../core/time')`) widens the key of the
// files that read that declaration, not of every file that imports something else from it.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-1259-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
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

describe('FR12100, FR12101, FR12102, FR12104: a TypeScript barrel a declaration imports whole (#1259)', () => {
  it('FR12100 FR12101 FR12102 FR12104 an export behind the barrel works out declarations for its file and the files that read the importing declaration', () => {
    const repo = fs.realpathSync(tmpDir('pm-1259-repo-'))
    const write = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    write('package.json', '{"name":"lazy","version":"1.0.0"}\n')
    write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler' } }))
    write('time/a.ts', 'export const acmeNow = (): number => 1\n')
    write('time/b.ts', 'export const fmt = (n: number): string => String(n)\n')
    write('time/index.ts', "export * from './a'\nexport * from './b'\n")
    write('core/time.ts', "export * from '../time'\n")
    write('app/lazy.ts', "export const loadTime = () => import('../core/time')\nexport const lazyLabel = 'x'\n")
    // The one file that names the declaration holding the import().
    write('app/user.ts', "import { loadTime } from './lazy'\nexport const user = async (): Promise<number> => (await loadTime()).acmeNow()\n")
    for (let n = 1; n <= 40; n++) {
      write(`app/c${n}.ts`, `import { fmt } from '../core/time'\nexport const c${n} = (): string => fmt(${n})\n`)
      write(`app/e${n}.ts`, `import { lazyLabel } from './lazy'\nimport { c${n} } from './c${n}'\nexport const e${n} = (): string => c${n}() + lazyLabel\n`)
      write(`other/z${n}.ts`, `export const z${n} = (): number => ${n}\n`)
    }
    const warm = fresh(repo)
    same(warm, repo)
    fs.appendFileSync(path.join(repo, 'other/z1.ts'), 'export const zz = (): number => 0\n')
    expect(same(warm, repo).declarations).toEqual([1, 126])
    // FR12100: the edited file, lazy.ts (whose loadTime reads the barrel whole) and user.ts (which names loadTime); not the 40 files
    // that name only lazyLabel.
    fs.appendFileSync(path.join(repo, 'time/a.ts'), 'export function probe(): number { return 1 }\n')
    const behind = same(warm, repo)
    expect(behind.declarations).toEqual([3, 126])
    // FR12102: the debug line names the changed file read whole and the import that reads it.
    expect(behind.log).toMatch(/declaration keys of 2 files changed, app\/lazy\.ts first: they read time\/a\.ts whole through the import in app\/lazy\.ts/)
    // FR12101: an importer that starts naming loadTime reads the barrel whole from then on.
    write('app/e1.ts', "import { lazyLabel, loadTime } from './lazy'\nimport { c1 } from './c1'\nexport const e1 = (): string => c1() + lazyLabel + String(loadTime)\n")
    expect(same(warm, repo).declarations).toEqual([1, 126])
    fs.appendFileSync(path.join(repo, 'time/b.ts'), 'export const probe2 = (): number => 2\n')
    expect(same(warm, repo).declarations).toEqual([4, 126])
    fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(warm, { recursive: true, force: true })
  }, 300000)
})
