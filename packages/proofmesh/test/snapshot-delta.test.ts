import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #31 FR3035 to FR3038: ids derive from content, so an edit changes few rows, and every snapshot but the newest is kept as the rows that differ.
const CURRENCY = 'packages/format/src/currency.ts'
const setup = () => {
  const repo = tmpDir('pm-delta-')
  fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return { repo, d }
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo])
  expect(r.status, r.stderr).toBe(0)
  return /snapshot (snap_\w+) (published|unchanged)/.exec(r.stdout)![1]!
}
const edit = (repo: string, from: string, to: string) => {
  const file = path.join(repo, CURRENCY), before = fs.readFileSync(file, 'utf8')
  expect(before).toContain(from)
  fs.writeFileSync(file, before.replace(from, to))
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const has = (d: string, id: string, ext: string) => fs.existsSync(path.join(d, 'snapshots', `${id}.${ext}`))
const BODY = '  return `${'

describe('#31 a snapshot is the rows that differ from the newest', () => {
  it('FR3035 a row unchanged between two snapshots has the same id in both', () => {
    const { repo, d } = setup()
    const first = index(d, repo), before = dump(d, first)
    edit(repo, BODY, '  const a = 1;\n' + BODY)
    const second = index(d, repo), after = dump(d, second)
    const ids = (text: string, table: string, notIn: string) => text.trim().split('\n').map((l) => JSON.parse(l) as { table: string; row: Record<string, string> }).filter((l) => l.table === table && !String(l.row.path ?? l.row.stable_key).includes(notIn)).map((l) => l.row.id)
    const unedited = ids(before, 'symbol', 'currency'), kept = new Set(ids(after, 'symbol', 'currency'))
    expect(unedited.length).toBeGreaterThan(5)
    expect(unedited.every((id) => kept.has(id!))).toBe(true)
  }, 120000)

  it('FR3036 FR3037 only the newest snapshot stays a whole file, and an older one answers as it did when sealed', () => {
    const { repo, d } = setup()
    const first = index(d, repo), dumps = new Map([[first, dump(d, first)]])
    for (const n of [1, 2, 3]) {
      edit(repo, n === 1 ? BODY : `const a = ${n - 1};`, n === 1 ? '  const a = 1;\n' + BODY : `const a = ${n};`)
      const id = index(d, repo)
      dumps.set(id, dump(d, id))
    }
    const ids = [...dumps.keys()]
    expect(ids.map((id) => has(d, id, 'db'))).toEqual([false, false, false, true])
    expect(ids.map((id) => has(d, id, 'delta'))).toEqual([true, true, true, false])
    for (const [id, text] of dumps) expect(dump(d, id), id).toBe(text)
    // The delta is a fraction of the file it rebuilds from.
    expect(fs.statSync(path.join(d, 'snapshots', `${first}.delta`)).size).toBeLessThan(fs.statSync(path.join(d, 'snapshots', `${ids[3]}.db`)).size / 4)
    // A revert answers from the first snapshot, which is then current though it is only a delta; the next edit still compacts the one before it.
    fs.writeFileSync(path.join(repo, CURRENCY), fs.readFileSync(path.join(fixtureRepo('ts-invoicing'), CURRENCY), 'utf8'))
    expect(index(d, repo)).toBe(first)
    edit(repo, BODY, '  const b = 1;\n' + BODY)
    const next = index(d, repo)
    expect([first, ...ids.slice(1)].map((id) => has(d, id, 'db'))).toEqual([false, false, false, false])
    expect(has(d, next, 'db')).toBe(true)
    for (const [id, text] of dumps) expect(dump(d, id), id).toBe(text)
  }, 300000)

  it('FR3038 retiring a snapshot a pinned one rebuilds from leaves the pinned one answering as it did', () => {
    const { repo, d } = setup()
    const first = index(d, repo), want = dump(d, first)
    const ids = [first]
    for (const n of [1, 2]) { edit(repo, n === 1 ? BODY : 'const a = 1;', n === 1 ? '  const a = 1;\n' + BODY : 'const a = 2;'); ids.push(index(d, repo)) }
    expect(cli(['--data-dir', d, 'snapshot', 'pin', first]).status).toBe(0)
    const r = cli(['--data-dir', d, 'gc', '--keep', '1'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`retire ${ids[1]}`)
    expect(has(d, ids[1]!, 'delta') || has(d, ids[1]!, 'db')).toBe(false)
    expect(dump(d, first)).toBe(want)
    expect(has(d, first, 'delta')).toBe(true)
  }, 300000)
})
