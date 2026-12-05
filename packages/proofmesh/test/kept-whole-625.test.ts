import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #625 (FR11183, FR11184): a snapshot that could not be compacted stays whole, and later seals do not diff it again (that re-diff cost two seconds a seal on a large repository).
const BIG = 'packages/format/src/generated.ts'
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  return /snapshot (snap_\w+) (published|unchanged)/.exec(r.stdout)![1]!
}
const has = (d: string, id: string, ext: string) => fs.existsSync(path.join(d, 'snapshots', `${id}.${ext}`))

describe('#625 a snapshot kept whole is not diffed on every seal', () => {
  it('FR11183 FR11184 a snapshot kept whole once stays whole when it is not the one the new snapshot replaces', () => {
    const repo = tmpDir('pm-whole-')
    fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const first = index(d, repo)
    // A second snapshot with many more rows: the first is over the diff budget against it, so it stays whole.
    fs.writeFileSync(path.join(repo, BIG), Array.from({ length: 3000 }, (_, n) => `export function f${n}(a: number): number { return a + ${n} }\n`).join(''))
    const second = index(d, repo)
    expect([has(d, first, 'db'), has(d, first, 'delta')]).toEqual([true, false])
    // A third close to the first: the first would now compact, but it was tried once and is not the snapshot being replaced.
    fs.rmSync(path.join(repo, BIG))
    fs.appendFileSync(path.join(repo, 'packages/format/src/currency.ts'), '\nexport const third = 3\n')
    const third = index(d, repo)
    expect(new Set([first, second, third]).size).toBe(3)
    expect([has(d, first, 'db'), has(d, first, 'delta')]).toEqual([true, false])
    expect(has(d, third, 'db')).toBe(true)
    // Retired, the snapshot takes its record of staying whole with it.
    const marker = path.join(d, 'cache', 'whole', first)
    expect(fs.existsSync(marker)).toBe(true)
    expect(cli(['--data-dir', d, 'gc', '--keep', '1']).status).toBe(0)
    expect([has(d, first, 'db'), fs.existsSync(marker)]).toEqual([false, false])
  }, 180000)
})
