import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #731 FR7914 (the entries and the changelog line): a file that failed by its content must not make every later index build the whole snapshot, and a whole build says why.
const CURRENCY = 'packages/format/src/currency.ts'
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
const BAD_YAML = 'services:\n  web: [unclosed\n   bad: : :\n'
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string, flags: string[] = []) => {
  const r = cli(['--data-dir', d, 'index', repo, ...flags], DEBUG)
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), why: r.stdout.split('\n').filter((l) => l.startsWith('snapshot built whole')), out: r.stdout }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const repoWith = (files: Record<string, string | Buffer>) => {
  const repo = tmpDir('pm-failed-')
  fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
  for (const [p, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, p), text)
  return repo
}
const append = (repo: string, text: string) => fs.appendFileSync(path.join(repo, CURRENCY), text)
/** The patched snapshot is the clean one, row for row, and says the same of the failed file. */
const sameAsClean = (repo: string, d: string, id: string) => {
  const clean = fresh(repo)
  expect(index(clean, repo).id).toBe(id)
  expect(dump(d, id)).toBe(dump(clean, id))
}

describe('#731 a file that failed by its content', () => {
  it('FR7910 FR7911 stays failed and reported while an edit elsewhere patches the snapshot, which equals a clean index', () => {
    const repo = repoWith({ 'docker-compose.yml': BAD_YAML })
    const d = fresh(repo)
    const first = index(d, repo)
    expect(first.why).toEqual([])
    expect(first.out).toContain('failed docker-compose.yml: invalid_yaml')
    append(repo, '\nexport const added = 1\n')
    const again = index(d, repo)
    expect([again.patched, again.why]).toEqual([true, []])
    expect(again.out).toMatch(/failed 1\b/)
    expect(again.out).toContain('failed docker-compose.yml: invalid_yaml')
    sameAsClean(repo, d, again.id)
    // And again, from the patched snapshot.
    append(repo, 'export const addedToo = 2\n')
    expect(index(d, repo).patched).toBe(true)
  })

  it('FR7910 FR7911 a file that is not UTF-8 does the same', () => {
    const repo = repoWith({ 'blob.ts': Buffer.from([0xff, 0xfe, 0x80, 0x0a]) })
    const d = fresh(repo)
    expect(index(d, repo).out).toContain('failed blob.ts: not_utf8')
    append(repo, '\nexport const added = 1\n')
    const again = index(d, repo)
    expect([again.patched, again.why]).toEqual([true, []])
    expect(again.out).toContain('failed blob.ts: not_utf8')
    sameAsClean(repo, d, again.id)
  })

  it('FR7912 a failed file whose content changed builds whole, and says which file', () => {
    const repo = repoWith({ 'docker-compose.yml': BAD_YAML })
    const d = fresh(repo)
    index(d, repo)
    fs.writeFileSync(path.join(repo, 'docker-compose.yml'), `${BAD_YAML}   worse: [\n`)
    const again = index(d, repo)
    expect(again.patched).toBe(false)
    expect(again.why).toEqual(['snapshot built whole: build analyses docker-compose.yml again'])
    sameAsClean(repo, d, again.id)
    // A newly failing file is not patched either.
    fs.writeFileSync(path.join(repo, 'extra-compose.yml'), BAD_YAML)
    const newly = index(d, repo)
    expect(newly.patched).toBe(false)
    expect(newly.why).toEqual(['snapshot built whole: the files differ: extra-compose.yml is added and no patching adapter analyses it'])
  })

  it('FR7913 a whole build prints one line saying why, in the output and with --timings; a first index prints none', () => {
    const repo = repoWith({})
    const d = fresh(repo)
    expect(index(d, repo).why).toEqual([])
    const id = /repo_\w+/.exec(cli(['--data-dir', d, 'repo', 'list']).stdout)![0]
    expect(cli(['--data-dir', d, 'repo', 'config', id, '--adapter', 'typescript', '--memory-mb', '3000']).status).toBe(0)
    const again = index(d, repo, ['--timings'])
    expect(again.patched).toBe(false)
    expect(again.why).toHaveLength(1)
    expect(again.why[0]).toMatch(/^snapshot built whole: its identity differs in .*config_hash/)
    expect(again.out).toContain('timings in milliseconds')
    expect(again.why[0]).not.toContain('Invoice')
  })
})
