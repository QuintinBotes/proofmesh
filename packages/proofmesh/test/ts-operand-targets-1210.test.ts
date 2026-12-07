import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1210: `create(c ? A : B)` infers T from each operand and keeps whichever the checker made first, and `a ?? b()` is a union of two
// function types the checker reduces to the one it made first, so a call or a property key through either followed the order the checker
// read files in. A one-edit warm index reads the edited files first; a cold one reads in path order.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const files: Record<string, string> = {
  // Read first in path order: it makes `typeof Part` and getToRef's return type before use.ts makes `typeof MobilePart` and `Short`.
  'a.ts': [
    "import { Part } from './parts'",
    "import { getToRef } from './ref'",
    'export function warmup() {',
    '  const P = Part',
    '  const g = getToRef()',
    "  g({ pathname: '' })",
    '  return new P()',
    '}',
    '',
  ].join('\n'),
  'parts.ts': [
    'export class Part { layout(w: number, h: number) { return w + h } }',
    'export class MobilePart { layout(w: number, h: number) { return w - h } }',
    'export function create<T>(ctor: new () => T): T { return new ctor() }',
    '',
  ].join('\n'),
  'mobile.ts': [
    "import { MobilePart } from './parts'",
    'export const mobile: MobilePart = new MobilePart()',
    "export type Short = (opts: { pathname: string }) => string",
    "export const short: Short = (opts) => opts.pathname",
    '',
  ].join('\n'),
  'desk.ts': [
    "import { Part } from './parts'",
    "import { getToRef } from './ref'",
    'export const desk: Part = new Part()',
    "export const long = getToRef()",
    '',
  ].join('\n'),
  'ref.ts': [
    'export interface Opts { pathname: string }',
    'export function getToRef(): (opts: Opts) => string { return (o) => o.pathname }',
    '',
  ].join('\n'),
  'use.ts': [
    "import { create, MobilePart, Part } from './parts'",
    "import { getToRef } from './ref'",
    "import type { Short } from './mobile'",
    'export function run(m: boolean, toRef?: Short) {',
    '  const part = create(m ? MobilePart : Part)',
    '  part.layout(1, 2)',
    '  const impl = toRef ?? getToRef()',
    "  return impl({ pathname: '/' })",
    '}',
    '',
  ].join('\n'),
}

const fresh = (repo: string) => {
  const d = tmpDir('pm-1210-')
  for (const args of [['init'], ['repo', 'add', repo]]) expect(cli(['--data-dir', d, ...args]).status).toBe(0)
  return d
}
const snapshotOf = (stdout: string) => /snapshot (snap_\w+) (?:published|unchanged)/.exec(stdout)![1]!
const index = (d: string, repo: string, env: Record<string, string> = {}) => {
  const r = cli(['--data-dir', d, 'index', repo], env)
  expect(r.status, r.stderr).toBe(0)
  for (const m of r.stderr.matchAll(/"msg":"warm adapter started".*"pid":(\d+)/g)) started.add(Number(m[1]))
  return snapshotOf(r.stdout)
}
const dump = (d: string, id: string) => { const r = cli(['--data-dir', d, 'debug', 'dump', '--normalized', id]); expect(r.status, r.stderr).toBe(0); return r.stdout }
const cold = (repo: string) => { const d = fresh(repo), id = index(d, repo); return { d, id, text: dump(d, id) } }
const write = (repo: string, p: string, text: string) => fs.writeFileSync(path.join(repo, p), text)

describe('FR11640, FR11641, FR11642: TypeScript calls and property keys that do not follow the operand the checker made first (#1210)', () => {
  it('FR11640 FR11641 seal the same dump warm after an unrelated edit as cold, with every operand\'s method and property key', () => {
    const repo = fs.realpathSync(tmpDir('pm-1210-repo-'))
    for (const [p, text] of Object.entries(files)) write(repo, p, text)
    write(repo, 'tsconfig.json', JSON.stringify({ compilerOptions: { strict: true } }))
    // A warm index that reads ref.ts and use.ts first, after an edit that changes none of these facts; cold reads a.ts first.
    const warm = fresh(repo)
    index(warm, repo, WARM)
    for (const p of ['ref.ts', 'use.ts']) fs.appendFileSync(path.join(repo, p), 'export const unrelated = 1\n')
    const w = index(warm, repo, WARM), c = cold(repo)
    expect(w).toBe(c.id)
    expect(dump(warm, w)).toBe(c.text)

    const rows = c.text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> })
    const names = new Map(rows.filter((r) => r.table === 'symbol').map((r) => [r.row.id, r.row.qualified_name]))
    // FR11640: `part.layout` is ambiguous between both operands' methods, not the one inference kept.
    const layout = rows.find((r) => r.table === 'assertion' && r.row.type === 'calls' && String(r.row.detail).includes('"callee":"layout"'))!
    expect(layout.row.resolution).toBe('ambiguous')
    expect(rows.filter((r) => r.table === 'assertion_candidate' && r.row.assertion_id === layout.row.id).map((r) => names.get(r.row.symbol_id)).sort())
      .toEqual(['parts:MobilePart.layout', 'parts:Part.layout'])
    // FR11641: the literal passed to `impl` writes the key of each operand's parameter type; a.ts's `g({ pathname })` writes Opts's.
    const keys = rows.filter((r) => r.table === 'assertion' && String(r.row.detail).includes('property_key')).map((r) => `${r.row.site_path} ${names.get(r.row.target_id)}`).sort()
    expect(keys).toEqual(['a.ts ref:Opts.pathname', 'use.ts mobile:Short.opts.pathname', 'use.ts ref:Opts.pathname'])
  }, 240000)
})
