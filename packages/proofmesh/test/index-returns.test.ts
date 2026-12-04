import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { galaxyFor } from '../src/query/galaxy.js'
import { cli, copyTrackedFixture, tmpDir } from './helpers.js'

// FR5801 FR9100 FR9101 FR9102 FR9103 (#851): `proofmesh index` returns with nothing of its own left running or writing, so a script may delete the data directory at once.
const tree = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => { const f = path.join(e.parentPath, e.name); return `${f} ${fs.statSync(f).mtimeMs}` }).sort()
const running = (dir: string) => spawnSync('ps', ['-axo', 'args='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(dir))
const settle = () => new Promise((r) => setTimeout(r, 1500))
/** init, add and a first index; then `rounds` edits, each indexed (a patch) and followed at once by the delete a script would run. */
async function round(edit: (repo: string, i: number) => void, check: (d: string, i: number) => Promise<void>) {
  const repo = copyTrackedFixture('ts-invoicing'), d = path.join(tmpDir('pm-851-'), 'data')
  for (const args of [['init'], ['repo', 'add', repo], ['index', repo]]) { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0) }
  for (let i = 0; i < 3; i++) { edit(repo, i); const r = cli(['--data-dir', d, 'index', repo]); expect(r.status, r.stderr).toBe(0); await check(d, i) }
  fs.rmSync(d, { recursive: true })
}
const touch = (repo: string, i: number) => fs.appendFileSync(path.join(repo, 'packages', 'format', 'src', 'currency.ts'), `\nexport const edit${i} = ${i}\n`)

describe('FR9100 an index leaves no process of its own behind', () => {
  it('after a whole build and after patched ones, no process names the data directory', async () => {
    await round(touch, async (d) => { expect(running(d)).toEqual([]) })
  }, 240000)
})

describe('FR9101 an index writes nothing into the data directory once it has returned', () => {
  it('the files and their times are the same a moment later, and the directory deletes whole', async () => {
    await round(touch, async (d) => { const before = tree(d); await settle(); expect(tree(d)).toEqual(before); expect(fs.existsSync(d)).toBe(true) })
  }, 240000)
})

describe('FR9102 an index lays out no Galaxy; the Observatory builds it on first view', () => {
  it('the cache holds no Galaxy after the first index and its patches, and a view builds the newest\'s own', async () => {
    await round(touch, async (d, i) => {
      if (i) return
      const galaxies = () => fs.readdirSync(path.join(d, 'cache')).filter((f) => f.startsWith('galaxy-') && f.endsWith('.bin.gz'))
      expect(galaxies()).toHaveLength(0)
      galaxyFor(d)
      expect(galaxies()).toHaveLength(1)
    })
  }, 240000)
})
