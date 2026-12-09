import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1303: a cold first TypeScript index of several programs makes, reads and releases one program at a time, and seals the facts a warm
// index, which holds every program, seals for the same tree. FR12350 to FR12353.
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const fresh = (repo: string) => {
  const d = tmpDir('pm-release-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#1303 a cold TypeScript index releases each program before it makes the next', () => {
  it('FR12350 FR12351 FR12352 FR12353 three programs are each released after declarations and after analysis, in turn, with the facts a warm index seals', () => {
    const repo = tmpDir('pm-release-repo-')
    const write = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
    write('package.json', '{"name":"release","version":"1.0.0","private":true}\n')
    // Options that check differently keep the packages in separate programs.
    for (const [name, options] of [['a', '"strict": true'], ['b', '"strict": false'], ['c', '"strict": true, "noImplicitReturns": true']]) {
      write(`packages/${name}/tsconfig.json`, `{"compilerOptions":{${options},"target":"ES2022","module":"commonjs"},"include":["src"]}\n`)
    }
    write('packages/a/src/alpha.ts', 'export class Alpha { run(n: number): number { return n + 1 } }\nexport function alpha(): Alpha { return new Alpha() }\n')
    write('packages/b/src/beta.ts', "import { alpha } from '../../a/src/alpha'\nexport function beta(): number { return alpha().run(2) }\n")
    write('packages/c/src/gamma.ts', "import { beta } from '../../b/src/beta'\nimport { Alpha } from '../../a/src/alpha'\nexport const gamma = (): number => beta() + new Alpha().run(3)\n")
    const cold = fresh(repo), r = cli(['--data-dir', cold, 'index', repo], { PROOFMESH_LOG_LEVEL: 'debug' })
    expect(r.status, r.stderr).toBe(0)
    const released = [...r.stderr.matchAll(/program (\d+) of (\d+) released after (declarations|analysis)/g)].map((m) => `${m[1]}/${m[2]} ${m[3]}`)
    expect(released).toEqual(['1/3 declarations', '2/3 declarations', '3/3 declarations', '1/3 analysis', '2/3 analysis', '3/3 analysis'])
    const warm = fresh(repo), w = cli(['--data-dir', warm, 'index', repo], { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' })
    expect(w.status, w.stderr).toBe(0)
    for (const m of w.stderr.matchAll(/"msg":"warm adapter started".*"pid":(\d+)/g)) started.add(Number(m[1]))
    expect(w.stderr).not.toMatch(/released after/)
    const id = snapshotOf(r.stdout)
    expect(snapshotOf(w.stdout)).toBe(id)
    expect(dump(cold, id)).toBe(dump(warm, id))
    expect(dump(cold, id)).toContain('Alpha.run')
  })
})
