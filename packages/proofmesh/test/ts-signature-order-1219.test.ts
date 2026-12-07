import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1219: `create(mobile ? MobilePart : Part)` infers `MobilePart | Part`, and the checker reduces that union of two structurally identical
// classes to whichever it created first. A one-edit warm index reads the edited file first; a cold one reads in path order. The spreading
// function sits in the edited file, so its inferred signature is printed in both orders.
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
  'use.ts': [
    "import { harness } from './harness'",
    "import { Store } from './parts'",
    'export function grid(store: Store) {',
    '  const ui = harness(store)',
    '  const services = { size: 1 }',
    '  return { ...ui, ...services }',
    '}',
    'export function run() {',
    '  const { part } = grid(new Store())',
    '  return part.layout(3, 4)',
    '}',
    '',
  ].join('\n'),
}

const fresh = (repo: string) => {
  const d = tmpDir('pm-1219-')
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

describe('FR11740, FR11741: TypeScript inferred signatures independent of checker order (#1219)', () => {
  it('FR11740 prints the same signature warm after an edit to its file as cold', () => {
    const repo = fs.realpathSync(tmpDir('pm-1219-repo-'))
    for (const [p, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, p), text)
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))
    const warm = fresh(repo)
    index(warm, repo, WARM)
    fs.appendFileSync(path.join(repo, 'use.ts'), 'export const unrelated = 1\n')
    const w = index(warm, repo, WARM), d = fresh(repo), c = index(d, repo), text = dump(d, c)
    const grid = (t: string) => t.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> })
      .find((r) => r.table === 'symbol' && r.row.qualified_name === 'use:grid')?.row.signature
    expect(grid(dump(warm, w))).toBe(grid(text))
    expect(dump(warm, w)).toBe(text)
    expect(w).toBe(c)
    fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(warm, { recursive: true, force: true }); fs.rmSync(d, { recursive: true, force: true })
  }, 240000)
})
