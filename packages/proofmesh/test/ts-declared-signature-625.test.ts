import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir, withSnapshot } from './helpers.js'

// #625 (FR11179, FR11180): a library member's signatures are printed as declared, not as the first call site's receiver instantiates them, so a
// file's cached facts do not depend on which file the checker reached first, and a one-edit index seals what a clean one does.
const fresh = (repo: string) => { const d = tmpDir(); for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0); return d }
const index = (d: string, repo: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+) (?:published|unchanged)/.exec(r.stdout)![1]! }
const sealed = (d: string) => withSnapshot(d, (db) => ({
  map: db.prepare("select declarations from external_symbol where name = 'Array.map' or (name like '%map' and declarations like '%callbackfn%')").pluck().all(),
  replay: db.prepare("select value from meta where key = 'replay_facts'").pluck().get(),
}))

describe('#625 library signatures do not depend on the order files are checked in', () => {
  it('FR11179 FR11180 prints Array.map as declared, and a one-edit index that stops calling it in one file seals what a clean index seals', () => {
    const repo = tmpDir('pm-declared-')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"target":"es2022"}}\n')
    fs.writeFileSync(path.join(repo, 'a.ts'), "export const a = () => ['x'].map((s) => s.length)\n")
    fs.writeFileSync(path.join(repo, 'b.ts'), 'export const b = () => [1].map((n) => n + 1)\n')
    const warm = fresh(repo)
    index(warm, repo)
    const map = sealed(warm).map.join('\n')
    expect(map).toContain('value: T')
    expect(map).not.toMatch(/value: (string|number)/)
    // b.ts is not analysed again: its cached facts must be what a clean index works out for it now that a.ts no longer calls map.
    fs.writeFileSync(path.join(repo, 'a.ts'), "export const a = () => 'x'.length\n")
    const id = index(warm, repo), cold = fresh(repo)
    expect(id).toBe(index(cold, repo))
    expect(sealed(warm)).toEqual(sealed(cold))
  }, 300_000)
})
