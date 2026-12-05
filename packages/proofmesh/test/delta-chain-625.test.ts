import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { chainDelta, readDelta } from '../src/meshstore/delta.js'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #625 (FR11181, FR11182): a snapshot kept as a chain of deltas is rebuilt by one composed delta, so opening one a revert made current again
// costs one pass however many edits came after it.
const CURRENCY = 'packages/format/src/currency.ts'
const BODY = '  return `${'
const index = (d: string, repo: string) => { const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+) (published|unchanged)/.exec(r.stdout)![1]! }
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }

describe('#625 a chain of snapshot deltas is composed before it is applied', () => {
  it('FR11181 FR11182 the first of four snapshots rebuilds from the newest whole file by one delta, to the rows it had when sealed, also after a revert made it current', () => {
    const repo = tmpDir('pm-chain-')
    fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
    const d = tmpDir()
    for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
    const file = path.join(repo, CURRENCY), original = fs.readFileSync(file, 'utf8')
    const first = index(d, repo), sealed = dump(d, first)
    const ids = [first]
    for (const n of [1, 2, 3]) { fs.writeFileSync(file, original.replace(BODY, `  const a = ${n};\n${BODY}`)); ids.push(index(d, repo)) }
    // A chain: each delta rebuilds from the next snapshot, the last from the one whole file.
    expect(readDelta(d, first)!.base).toBe(ids[1])
    const whole = chainDelta(d, first)!
    expect(whole.base).toBe(ids[3])
    expect(whole.id).toBe(first)
    expect(chainDelta(d, ids[3]!)).toBeUndefined()
    expect(dump(d, first)).toBe(sealed)
    // A revert makes the first current again; the next edit patches and the first still answers as sealed.
    fs.writeFileSync(file, original)
    expect(index(d, repo)).toBe(first)
    expect(dump(d, first)).toBe(sealed)
  }, 300_000)
})
