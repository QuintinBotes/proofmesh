import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cli, tmpDir } from './helpers.js'

// #1213: the checker reduces `c ? A : B` to whichever of two identical types it made first, also where the result reaches a call or a
// property read through a destructured return value, a generic call or a callback's return. A one-edit warm index reads the edited files
// first; a cold one reads in path order.
const WARM = { PROOFMESH_WARM: '1', PROOFMESH_LOG_LEVEL: 'debug', PROOFMESH_WARM_IDLE_MS: '120000' }
const started = new Set<number>()
afterAll(() => { for (const pid of started) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })

const files: Record<string, string> = {
  // Read first in path order: it makes `typeof Part` before harness.ts makes `typeof MobilePart`.
  'a.ts': [
    "import { Part } from './parts'",
    'export function warmup() {',
    '  const P = Part',
    '  return new P()',
    '}',
    '',
  ].join('\n'),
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
  // Read before tokens.ts in path order, so a cold index makes getToken's return type first.
  'auth.ts': [
    "export type Provider = 'a' | 'b'",
    'export class Auth {',
    "  async getToken(silent: boolean): Promise<{ readonly token: string; readonly provider: Provider } | undefined> {",
    "    return this.getTokenFor('a', silent)",
    '  }',
    "  async getTokenFor(provider: Provider, silent: boolean): Promise<{ readonly token: string; readonly provider: Provider } | undefined> {",
    "    return silent ? undefined : { token: 't', provider }",
    '  }',
    '}',
    '',
  ].join('\n'),
  // Read first by a warm index after an edit to it: its first `?:` makes getTokenFor's return type first.
  'tokens.ts': [
    "import { Auth, type Provider } from './auth'",
    'export function trace<T>(fn: () => Promise<T>): Promise<T> { return fn() }',
    'export class Tokens {',
    '  constructor(private readonly auth: Auth) {}',
    '  async remove(provider?: Provider) {',
    '    const auth = provider ? await this.auth.getTokenFor(provider, false) : await this.auth.getToken(false)',
    "    if (!auth) throw new Error('none')",
    '    return auth.token',
    '  }',
    '  async list(provider?: Provider) {',
    '    const auth = await trace(async () => {',
    '      const auth = provider ? await this.auth.getTokenFor(provider, false) : await this.auth.getToken(false)',
    "      if (!auth) throw new Error('none')",
    '      return auth',
    '    })',
    '    return auth.provider',
    '  }',
    '}',
    '',
  ].join('\n'),
  'use.ts': [
    "import { harness } from './harness'",
    "import { Store } from './parts'",
    'export function run() {',
    '  const { part } = harness(new Store())',
    '  return part.layout(1, 2)',
    '}',
    '',
  ].join('\n'),
}

const fresh = (repo: string) => {
  const d = tmpDir('pm-1213-')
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

describe('FR11680, FR11681, FR11682: TypeScript calls and property reads whose receiver flows from an operand the checker made first (#1213)', () => {
  it('FR11680 FR11681 seal the same dump warm after an unrelated edit as cold, ambiguous over every operand\'s method and without a read of one operand\'s property', () => {
    const repo = fs.realpathSync(tmpDir('pm-1213-repo-'))
    for (const [p, text] of Object.entries(files)) write(repo, p, text)
    write(repo, 'tsconfig.json', JSON.stringify({ compilerOptions: { strict: true } }))
    // A warm index that reads tokens.ts and use.ts first, after an edit that changes none of these facts; cold reads a.ts first.
    const warm = fresh(repo)
    index(warm, repo, WARM)
    for (const p of ['tokens.ts', 'use.ts']) fs.appendFileSync(path.join(repo, p), 'export const unrelated = 1\n')
    const w = index(warm, repo, WARM), c = cold(repo)
    expect(w).toBe(c.id)
    expect(dump(warm, w)).toBe(c.text)

    const rows = c.text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> })
    const names = new Map(rows.filter((r) => r.table === 'symbol').map((r) => [r.row.id, r.row.qualified_name]))
    // FR11680: `part.layout`, with `part` destructured from harness's return, is ambiguous between both operands' methods.
    const layout = rows.find((r) => r.table === 'assertion' && r.row.type === 'calls' && r.row.site_path === 'use.ts' && String(r.row.detail).includes('"callee":"layout"'))!
    expect(layout.row.resolution).toBe('ambiguous')
    expect(rows.filter((r) => r.table === 'assertion_candidate' && r.row.assertion_id === layout.row.id).map((r) => names.get(r.row.symbol_id)).sort())
      .toEqual(['parts:MobilePart.layout', 'parts:Part.layout'])
    // FR11681: `auth.token` and `auth.provider` read either method's return type, so neither one's property is named.
    const reads = rows.filter((r) => r.table === 'assertion' && r.row.type === 'references' && /<return>/.test(String(names.get(r.row.target_id))))
    expect(reads.map((r) => names.get(r.row.target_id))).toEqual([])
  }, 240000)
})
