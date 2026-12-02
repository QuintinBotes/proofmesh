import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, fixtureRepo, tmpDir } from './helpers.js'

// #797 FR8560 to FR8564: a changed file that reads an environment variable is patched like any other, and the snapshot is a clean index's.
const DEBUG = { PROOFMESH_LOG_LEVEL: 'debug' }
const CURRENCY = 'packages/format/src/currency.ts'
const ENV = 'packages/format/src/env.ts'
const fresh = (repo: string) => {
  const d = tmpDir()
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const index = (d: string, repo: string) => {
  const r = cli(['--data-dir', d, 'index', repo], DEBUG)
  expect(r.status, r.stderr).toBe(0)
  return { id: /snapshot (snap_\w+) published/.exec(r.stdout)![1]!, patched: r.stderr.includes('"msg":"patching snapshot"'), why: /built whole: ([^"]*)/.exec(r.stdout + r.stderr)?.[1] }
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const write = (repo: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }
const edit = (repo: string, file: string, change: (t: string) => string) => write(repo, file, change(fs.readFileSync(path.join(repo, file), 'utf8')))
const same = (repo: string, d: string, id: string) => {
  const clean = fresh(repo)
  expect(index(clean, repo).id).toBe(id)
  expect(dump(d, id)).toBe(dump(clean, id))
}
const reader = () => "export const mode = process.env.APP_MODE ?? 'dev';\n\nexport function label(name: string): string {\n  return `${mode}:${name}`;\n}\n"
const setup = () => {
  const repo = tmpDir('pm-envpatch-')
  fs.cpSync(fixtureRepo('ts-invoicing'), repo, { recursive: true })
  const d = fresh(repo)
  index(d, repo)
  return { repo, d }
}

describe('FR8560 FR8564 #797 environment-variable rows are patched', () => {
  it('FR8560 FR8561 adding a file that reads a variable, then editing it, adding a read, making one dynamic and dropping them, patches each time and equals a clean index', () => {
    const { repo, d } = setup()
    write(repo, ENV, reader())
    const steps = [
      (t: string) => t.replace("'dev'", "'prod'"),
      (t: string) => `${t}export const home = process.env.HOME ?? '';\n`,
      (t: string) => t.replace('process.env.APP_MODE', 'process.env[key]').replace('export const mode', 'const key = "A" + "B";\nexport const mode'),
      (t: string) => t.replace(/process\.env[^;]*;/g, "'x';"),
    ]
    const first = index(d, repo)
    expect([first.patched, first.why]).toEqual([true, undefined])
    same(repo, d, first.id)
    expect(dump(d, first.id)).toContain('APP_MODE')
    for (const step of steps) {
      edit(repo, ENV, step)
      const r = index(d, repo)
      expect([r.patched, r.why]).toEqual([true, undefined])
      same(repo, d, r.id)
    }
  }, 900000)

  it('FR8562 a variable first read in another file moves its symbol when the first reader stops reading it', () => {
    const { repo, d } = setup()
    write(repo, 'packages/format/src/a.ts', "export const a = process.env.SHARED ?? '';\n")
    write(repo, 'packages/format/src/z.ts', "export const z = process.env.SHARED ?? '';\nexport const only = process.env.ONLY_Z ?? '';\n")
    index(d, repo)
    edit(repo, 'packages/format/src/a.ts', () => "export const a = '';\n")
    const r = index(d, repo)
    expect([r.patched, r.why]).toEqual([true, undefined])
    same(repo, d, r.id)
    expect(dump(d, r.id)).toContain('ONLY_Z')
  }, 600000)

  it('FR8563 an edit to a file that does not read the environment keeps the rows of the files that do, patched', () => {
    const { repo, d } = setup()
    write(repo, ENV, reader())
    index(d, repo)
    edit(repo, CURRENCY, (t) => `${t}\nexport const unused = 1;\n`)
    const r = index(d, repo)
    expect([r.patched, r.why]).toEqual([true, undefined])
    same(repo, d, r.id)
  }, 600000)
})
