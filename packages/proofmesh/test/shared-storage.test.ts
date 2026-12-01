import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #626 FR4400 to FR4404: a rebuild shares what the edit left alone, and gc, backup and export keep that sharing safe.
const CURRENCY = 'packages/format/src/currency.ts'
const BODY = '  return `${'
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim()
const run = (...args: string[]) => { const r = cli(args); expect(r.status, r.stderr).toBe(0); return r.stdout }

function setup() {
  const repo = fs.realpathSync(tmpDir('pm-shared-'))
  fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
  git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'fixture')
  const d = tmpDir()
  run('--data-dir', d, 'init'); run('--data-dir', d, 'repo', 'add', repo)
  return { repo, d }
}
const index = (d: string, repo: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(run('--data-dir', d, 'index', repo))![1]!
/** Edit n of the file, each a different one-line change. */
const edit = (repo: string, n: number) => {
  const file = path.join(repo, CURRENCY), text = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, n === 1 ? text.replace(BODY, `  const a = 1;\n${BODY}`) : text.replace(`const a = ${n - 1};`, `const a = ${n};`))
}
const dump = (d: string, id: string) => run('--data-dir', d, 'debug', 'dump', '--normalized', id)
const bytes = (dir: string): number => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? bytes(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size), 0) : 0
/** What a data directory holds for snapshots: the sealed files and deltas, the evidence objects and the caches. */
const stored = (d: string) => ['snapshots', 'objects', 'cache'].reduce((n, s) => n + bytes(path.join(d, s)), 0)
const files = (d: string, ext: string) => fs.readdirSync(path.join(d, 'snapshots')).filter((f) => f.endsWith(ext)).sort()

describe('#626 snapshots share what an edit leaves alone', () => {
  it('FR4400 a one-edit rebuild adds under 5% of the cold snapshot to the data directory', () => {
    const { repo, d } = setup()
    const first = index(d, repo)
    const cold = fs.statSync(path.join(d, 'snapshots', `${first}.db`)).size
    let before = stored(d)
    for (const n of [1, 2, 3]) {
      edit(repo, n)
      index(d, repo)
      const grew = stored(d) - before
      expect(grew, `edit ${n} grew the data directory by ${grew} of ${cold} bytes`).toBeLessThan(cold * 0.05)
      before = stored(d)
    }
  }, 300000)

  it('FR4401 gc retires snapshots in the middle of a chain and leaves every retained one answering as sealed', () => {
    const { repo, d } = setup()
    const ids = [index(d, repo)]
    for (const n of [1, 2, 3, 4]) { edit(repo, n); ids.push(index(d, repo)) }
    const want = new Map(ids.map((id) => [id, dump(d, id)]))
    run('--data-dir', d, 'snapshot', 'pin', ids[1]!)
    const out = run('--data-dir', d, 'gc', '--keep', '2')
    // Retained: the two newest and the pinned one. Retired: the other two.
    for (const id of [ids[0]!, ids[2]!]) expect(out).toContain(`retire ${id}`)
    for (const id of [ids[0]!, ids[2]!]) expect(fs.readdirSync(path.join(d, 'snapshots')).filter((f) => f.startsWith(id))).toEqual([])
    for (const id of [ids[1]!, ids[3]!, ids[4]!]) expect(dump(d, id), id).toBe(want.get(id))
    expect(files(d, '.db')).toEqual([`${ids[4]}.db`])
    // gc again finds nothing to do, and retiring the pinned one afterwards still leaves the newest whole.
    expect(run('--data-dir', d, 'gc', '--keep', '2')).not.toMatch(/retire snap_/)
    run('--data-dir', d, 'snapshot', 'unpin', ids[1]!)
    run('--data-dir', d, 'gc', '--keep', '1')
    expect(files(d, '.delta')).toEqual([])
    expect(dump(d, ids[4]!)).toBe(want.get(ids[4]!))
  }, 300000)

  it('FR4403 gc deletes the cache files derived from a retired snapshot and keeps those of a retained one', () => {
    const { repo, d } = setup()
    const ids = [index(d, repo)]
    for (const n of [1, 2]) { edit(repo, n); ids.push(index(d, repo)) }
    const cache = path.join(d, 'cache')
    const derived = (id: string) => fs.readdirSync(cache).filter((f) => f.includes(id)).concat(fs.existsSync(path.join(cache, 'patch', `${id}.json`)) ? [`patch/${id}.json`] : [])
    // A Galaxy is built on first view; the terrain payloads are keyed by their bytes.
    for (const id of ids) run('--data-dir', d, 'debug', 'dump', '--normalized', id)
    fs.writeFileSync(path.join(cache, `galaxy-v11-${ids[0]}.bin.gz`), 'x')
    fs.writeFileSync(path.join(cache, `galaxy-v11-${ids[2]}.bin.gz`), 'x')
    fs.writeFileSync(path.join(cache, `terrain-v3-${'0'.repeat(64)}.bin`), 'x')
    run('--data-dir', d, 'gc', '--keep', '1')
    expect(derived(ids[0]!)).toEqual([])
    expect(derived(ids[1]!)).toEqual([])
    expect(derived(ids[2]!)).toContain(`galaxy-v11-${ids[2]}.bin.gz`)
    expect(fs.readdirSync(cache).filter((f) => f.startsWith('terrain-'))).toEqual([])
    expect(fs.existsSync(path.join(cache, 'facts.db'))).toBe(true)
  }, 300000)

  it('FR4402 FR4404 a backup of snapshots kept as deltas restores every one, and a materialised copy is left out', () => {
    const { repo, d } = setup()
    const ids = [index(d, repo)]
    for (const n of [1, 2]) { edit(repo, n); ids.push(index(d, repo)) }
    const want = ids.map((id) => dump(d, id))
    expect(files(d, '.delta')).toHaveLength(2)
    // A process still reading an older snapshot holds a rebuilt copy of it in the cache (a pid no process has stands in for it).
    fs.mkdirSync(path.join(d, 'cache', 'materialised', '999999999'), { recursive: true })
    fs.writeFileSync(path.join(d, 'cache', 'materialised', '999999999', `${ids[0]}.db`), 'copy')
    const b = path.join(tmpDir(), 'backup'), into = path.join(tmpDir(), 'restored')
    run('--data-dir', d, 'backup', b)
    expect(fs.existsSync(path.join(b, 'cache', 'materialised'))).toBe(false)
    run('restore', b, '--into', into)
    expect(files(into, '.delta')).toEqual(files(d, '.delta'))
    ids.forEach((id, i) => expect(dump(into, id), id).toBe(want[i]))
    // The restored directory is a working one: gc retires the middle of its chain and the rest still answers.
    run('--data-dir', into, 'gc', '--keep', '1')
    expect(dump(into, ids[2]!)).toBe(want[2])
  }, 300000)

  it('FR4402 a snapshot kept as a delta exports and imports as a whole one', () => {
    const { repo, d } = setup()
    const first = index(d, repo), want = dump(d, first)
    edit(repo, 1)
    index(d, repo)
    expect(files(d, '.delta')).toEqual([`${first}.delta`])
    const file = path.join(tmpDir(), 's.pms')
    run('--data-dir', d, 'snapshot', 'export', repo, '--snapshot', first, '--out', file)
    const clone = path.join(fs.realpathSync(tmpDir('pm-shared-clone-')), 'repo')
    execFileSync('git', ['clone', '-q', repo, clone])
    const b = tmpDir()
    run('--data-dir', b, 'init'); run('--data-dir', b, 'repo', 'add', clone)
    run('--data-dir', b, 'snapshot', 'import', clone, file)
    expect(dump(b, first)).toBe(want)
  }, 300000)
})
