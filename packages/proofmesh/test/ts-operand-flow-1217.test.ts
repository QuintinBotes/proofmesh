import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1217: as #1213, but the receiver reaches `c ? A : B` through an object literal that spreads another function's return, as on
// microsoft/vscode `const ui = createSessionsPartTestHarness(store); return { ...ui, ...services }`, then `first.part.layout()` and
// `const { part } = harness(); part.layout()`. A one-edit warm index reads the edited file first; a cold one reads in path order.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const files: Record<string, string> = {
  // Read first in path order: it makes `typeof Part` before harness.ts makes `typeof MobilePart`.
  'a.ts': ["import { Part } from './parts'", 'export function warmup() {', '  const P = Part', '  return new P()', '}', ''].join('\n'),
  'parts.ts': [
    'export class Part { layout(w: number, h: number) { return w + h } }',
    'export class MobilePart extends Part { override layout(w: number, h: number) { return w - h } }',
    'export class Store { add<T>(o: T): T { return o } }',
    'export function create<C extends new () => unknown, R extends InstanceType<C>>(ctor: C): R { return new ctor() as R }',
    '',
  ].join('\n'),
  'harness.ts': [
    "import { create, MobilePart, Part, Store } from './parts'",
    'export function harness(store: Store, mobile = false) {',
    '  const part = store.add(create(mobile ? MobilePart : Part))',
    '  return { store, part }',
    '}',
    '',
  ].join('\n'),
  'grid.ts': [
    "import { harness } from './harness'",
    "import { Store } from './parts'",
    'export function grid(store: Store) {',
    '  const ui = harness(store)',
    '  const services = { size: 1 }',
    '  return { ...ui, ...services }',
    '}',
    '',
  ].join('\n'),
  'use.ts': [
    "import { grid } from './grid'",
    "import { Store } from './parts'",
    'export function run() {',
    '  const first = grid(new Store())',
    '  const { part } = grid(new Store())',
    '  return first.part.layout(1, 2) + part.layout(3, 4)',
    '}',
    '',
  ].join('\n'),
}

const fresh = (repo: string) => {
  const d = tmpDir('pm-1217-')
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

describe('FR11720, FR11721: TypeScript calls whose receiver flows from an operand through a spread object literal (#1217)', () => {
  it('FR11720 seals the same dump warm after an unrelated edit as cold, ambiguous over every operand\'s method', () => {
    const repo = fs.realpathSync(tmpDir('pm-1217-repo-'))
    for (const [p, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, p), text)
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))
    // A warm index that reads use.ts first, after an edit that changes none of these facts; cold reads a.ts first.
    const warm = fresh(repo)
    index(warm, repo, WARM)
    fs.appendFileSync(path.join(repo, 'use.ts'), 'export const unrelated = 1\n')
    const w = index(warm, repo, WARM), d = fresh(repo), c = index(d, repo), text = dump(d, c)
    expect(w).toBe(c)
    expect(dump(warm, w)).toBe(text)

    const rows = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> })
    const names = new Map(rows.filter((r) => r.table === 'symbol').map((r) => [r.row.id, r.row.qualified_name]))
    const layouts = rows.filter((r) => r.table === 'assertion' && r.row.type === 'calls' && r.row.site_path === 'use.ts' && String(r.row.detail).includes('"callee":"layout"'))
    expect(layouts.map((r) => r.row.resolution)).toEqual(['ambiguous', 'ambiguous'])
    for (const layout of layouts) {
      expect(rows.filter((r) => r.table === 'assertion_candidate' && r.row.assertion_id === layout.row.id).map((r) => names.get(r.row.symbol_id)).sort())
        .toEqual(['parts:MobilePart.layout', 'parts:Part.layout'])
    }
  }, 240000)
})
