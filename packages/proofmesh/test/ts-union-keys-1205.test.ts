import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1205: a conditional receiver's type and an array of object literals are unions the checker reduces by type id, so which member survives,
// or comes first, follows which files the checker read first. A one-edit warm index reads the edited files first; a cold one reads in path order.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const files: Record<string, string> = {
  // Read first in path order: it makes `events` element type and `Parser<string>` before `use.ts` and `cases.ts` do.
  'a.ts': [
    "import { events } from './use'",
    "import { refined } from './parse'",
    'export const first = events.map(e => e.eventName)',
    "export const second = refined('x')",
    '',
  ].join('\n'),
  'use.ts': [
    'export const events: { eventName: string; data?: number }[] = []',
    'export const lifecycleEvents: { eventName: string; data?: number }[] = []',
    'export function record(c: boolean, eventName: string, data: number) {',
    '  (c ? lifecycleEvents : events).push({ eventName, data })',
    '}',
    '',
  ].join('\n'),
  'parse.ts': [
    'export type Parser<T> = (value: unknown) => T',
    'export function text(value: unknown): string { return String(value) }',
    'export function flag(value: unknown): boolean { return !!value }',
    'export const refined: Parser<string> = (value) => String(value)',
    '',
  ].join('\n'),
  'cases.ts': [
    "import { flag, refined, text } from './parse'",
    'export function run() {',
    "  const cases = [{ parser: text, valid: [''] }, { parser: refined, valid: [1] }, { parser: flag, valid: [true] }]",
    '  for (const { parser, valid } of cases) for (const v of valid) parser(v)',
    '}',
    '',
  ].join('\n'),
}

const fresh = (repo: string) => {
  const d = tmpDir('pm-1205-')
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

describe('FR11610, FR11611, FR11612: TypeScript facts that do not follow the order the checker made union members (#1205)', () => {
  it('FR11610 FR11611 seal the same dump cold in either file order and warm after an unrelated edit, with every operand\'s property key and the destructured callee', () => {
    const repo = fs.realpathSync(tmpDir('pm-1205-repo-'))
    for (const [p, text] of Object.entries(files)) write(repo, p, text)
    write(repo, 'tsconfig.json', JSON.stringify({ files: ['a.ts', 'use.ts', 'parse.ts', 'cases.ts'] }))
    const one = cold(repo)
    write(repo, 'tsconfig.json', JSON.stringify({ files: ['cases.ts', 'parse.ts', 'use.ts', 'a.ts'] }))
    const two = cold(repo)
    // Only tsconfig.json's own row differs between the two trees.
    const strip = (t: string) => t.split('\n').filter((l) => !l.includes('tsconfig.json') && !l.includes('"content_bloom"')).join('\n')
    expect(strip(two.text)).toBe(strip(one.text))

    // FR11610: the object literal writes the key of each operand's element type, not the one the reduced union kept.
    const targets = (text: string) => {
      const rows = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> })
      const names = new Map(rows.filter((r) => r.table === 'symbol').map((r) => [r.row.id, r.row.qualified_name]))
      return rows.filter((r) => r.table === 'assertion' && String(r.row.detail).includes('property_key')).map((r) => names.get(r.row.target_id)).sort()
    }
    expect(targets(one.text)).toEqual(['use:events.data', 'use:events.eventName', 'use:lifecycleEvents.data', 'use:lifecycleEvents.eventName'])
    // FR11611: a destructured callee whose union has a member typed by a function type keeps its binding and uses.
    expect(one.text).toMatch(/"table":"local_binding","row":\{[^}]*"name":"parser"/)

    // A warm index that reads use.ts and cases.ts first, after an edit that changes none of these facts.
    const warm = fresh(repo)
    index(warm, repo, WARM)
    for (const p of ['use.ts', 'cases.ts']) fs.appendFileSync(path.join(repo, p), 'export const unrelated = 1\n')
    const w = index(warm, repo, WARM), c = cold(repo)
    expect(w).toBe(c.id)
    expect(dump(warm, w)).toBe(c.text)
  }, 240000)
})
