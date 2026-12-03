import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, tmpDir, tool } from './helpers.js'

// #884: find_unused across a linked workspace. A shared library exports five functions; `web` uses one, `svc` reaches others only from a test or by a call that did not resolve.
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [] }, include: ['src'] })
const pkg = (name: string, extra: object = {}) => JSON.stringify({ name, version: '1.0.0', ...extra })
const MONEY_D_TS = 'export declare function formatMoney(n: number): string;\nexport declare function parseMoney(s: string): number;\nexport declare function roundMoney(n: number): number;\nexport declare function padMoney(s: string): string;\nexport declare function legacyMoney(n: number): number;\n'

function repo(files: Record<string, string>, installed = false): string {
  const dir = tmpDir('pm-unused-ws-')
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) }
  if (installed) {
    // What `npm install` leaves: the declarations of the library, never committed.
    const p = path.join(dir, 'node_modules', '@fx', 'money')
    fs.mkdirSync(p, { recursive: true })
    fs.writeFileSync(path.join(p, 'index.d.ts'), MONEY_D_TS)
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name: '@fx/money', version: '1.0.0', types: 'index.d.ts' }))
  }
  git(dir, 'init', '-q')
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true })
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'node_modules/\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
  return dir
}

const LIB = {
  'package.json': pkg('@fx/money', { main: 'src/index.ts', types: 'src/index.ts' }), 'tsconfig.json': TSCONFIG,
  'src/index.ts': ['export function formatMoney(n: number): string { return n.toFixed(2) }', 'export function parseMoney(s: string): number { return Number(s) }', 'export function roundMoney(n: number): number { return Math.round(n) }',
    'export function padMoney(s: string): string { return s.padStart(8) }', 'export function legacyMoney(n: number): number { return n }', 'export function localHelper(n: number): number { return n }', 'function hidden(): void {}', ''].join('\n'),
}
const WEB = { 'package.json': pkg('fx-web', { private: true, dependencies: { '@fx/money': '^1.0.0' } }), 'tsconfig.json': TSCONFIG, 'src/price.ts': "import { formatMoney } from '@fx/money'\nexport const price = (n: number) => formatMoney(n)\n" }
const SVC = {
  'package.json': pkg('fx-svc', { private: true, dependencies: { '@fx/money': '^1.0.0' } }), 'tsconfig.json': TSCONFIG,
  'src/money.test.ts': "import { roundMoney } from '@fx/money'\nexport const t = () => roundMoney(1.5)\n",
  'src/legacy.ts': 'declare const old: any\nexport const run = () => old.padMoney(1)\n',
}

function workspace(extra?: Record<string, string>) {
  const d = tmpDir()
  const run = (...args: string[]) => { const r = cli(['--data-dir', d, ...args]); expect(r.status, r.stderr).toBe(0); return r.stdout.trim() }
  run('init')
  const dirs = { lib: repo(LIB), web: repo(WEB, true), svc: repo(SVC, true) }
  const ids: Record<string, string> = {}
  for (const [name, dir] of Object.entries(dirs)) { ids[name] = run('repo', 'add', dir, '--name', name); run('index', dir) }
  run('workspace', 'add', 'money', ...Object.values(dirs))
  run('workspace', 'link', 'money')
  return { d, dirs, ids, run, extra }
}

type Row = { name: string; group: string; by?: string; sites?: number; inferred?: boolean }
const listed = (d: string, input: Record<string, unknown>) => {
  const env = tool(d, 'find_unused', input)
  return { env, rows: (env.data.symbols as Row[]).map(({ name, group, by, sites, inferred }) => ({ name, group, ...(by ? { by } : {}), ...(sites ? { sites } : {}), ...(inferred ? { inferred } : {}) })) }
}

describe('FR9680 FR9681 FR9682 FR9683 FR9684 FR9685 FR9686 FR9687 find_unused counts the other members of a linked workspace', () => {
  it('FR9680 without include_workspace the library answers for itself: every export is reachable_only_by public_export', () => {
    const { d, ids } = workspace()
    const { rows } = listed(d, { repository_id: ids.lib, kinds: ['function'] })
    expect(rows.filter((r) => r.group === 'reachable_only_by').map((r) => [r.name, r.by])).toEqual(['formatMoney', 'parseMoney', 'roundMoney', 'padMoney', 'legacyMoney', 'localHelper'].map((n) => [n, 'public_export']))
    expect(rows.find((r) => r.name === 'hidden')).toEqual({ name: 'hidden', group: 'unused' })
  }, 300000)

  it('FR9681 FR9682 with include_workspace a used export leaves the list, a test-only one is reachable_only_by test, an unresolved call by name makes possibly_used, and a public export no member uses stays public_export', () => {
    const { d, ids } = workspace()
    const { env, rows } = listed(d, { repository_id: ids.lib, kinds: ['function'], include_workspace: true })
    const byName = (n: string) => rows.find((r) => r.name === n)
    for (const n of ['parseMoney', 'legacyMoney', 'localHelper']) expect(byName(n)).toEqual({ name: n, group: 'reachable_only_by', by: 'public_export' })
    expect(byName('hidden')).toEqual({ name: 'hidden', group: 'unused' })
    expect(byName('roundMoney')).toEqual({ name: 'roundMoney', group: 'reachable_only_by', by: 'test' })
    expect(byName('padMoney')).toEqual({ name: 'padMoney', group: 'possibly_used', sites: 1 })
    expect(byName('formatMoney')).toBeUndefined()
    expect(env.data.totals).toMatchObject({ unused: 1, reachable_only_by: { test: 1, public_export: 3 }, possibly_used: 1 })
    // The members read, and the commit of each, are named; a public export is not called unused because an app outside the workspace may use it.
    expect(env.limitations.some((l) => /include_workspace read repo=svc@\w+, repo=web@\w+/.test(l) && l.includes('stays reachable_only_by public_export'))).toBe(true)
  }, 300000)

  it('FR9683 include_tests counts the other member\'s test as a user', () => {
    const { d, ids } = workspace()
    const { rows } = listed(d, { repository_id: ids.lib, kinds: ['function'], include_workspace: true, include_tests: true })
    expect(rows.some((r) => r.name === 'roundMoney')).toBe(false)
  }, 300000)

  it('FR9684 a member whose snapshot is older than the link file, and a member not in it, are each named, and no public export is called unused, whether a member is stale or not linked, or the library itself is stale', () => {
    const { d, dirs, ids, run } = workspace()
    fs.appendFileSync(path.join(dirs.web, 'src', 'price.ts'), '\n// changed\n')
    run('index', dirs.web)
    const extra = repo({ 'package.json': pkg('fx-batch'), 'tsconfig.json': TSCONFIG, 'src/job.ts': 'export const job = 1\n' })
    run('repo', 'add', extra, '--name', 'batch')
    run('workspace', 'add', 'money', extra)
    const { env } = listed(d, { repository_id: ids.lib, kinds: ['function'], include_workspace: true })
    expect(env.limitations.some((l) => l.includes('was built from older snapshots of web;'))).toBe(true)
    expect(env.limitations.some((l) => l.startsWith('batch is in workspace money but not in its link file'))).toBe(true)
    // A stale member and an unlinked member are present: the unused public export stays public_export.
    expect(listed(d, { repository_id: ids.lib, kinds: ['function'], include_workspace: true }).rows.find((r) => r.name === 'parseMoney')).toMatchObject({ group: 'reachable_only_by', by: 'public_export' })
    // The library itself changed after the link file: a symbol it holds now may be missing from the file's side, so it is not in the file's side; a public export is still never called unused.
    fs.appendFileSync(path.join(dirs.lib, 'src', 'index.ts'), 'export function newMoney(n: number): number { return n }\n')
    run('index', dirs.lib)
    const { rows } = listed(d, { repository_id: ids.lib, kinds: ['function'], include_workspace: true })
    expect(rows.find((r) => r.name === 'parseMoney')).toMatchObject({ group: 'reachable_only_by', by: 'public_export' })
  }, 300000)

  it('FR9685 a repository in no workspace says so and answers as before; the lean rows keep their tags', () => {
    const d = tmpDir(), dir = repo(LIB)
    expect(cli(['--data-dir', d, 'init']).status).toBe(0)
    const id = cli(['--data-dir', d, 'repo', 'add', dir]).stdout.trim()
    expect(cli(['--data-dir', d, 'index', dir]).status).toBe(0)
    const { env, rows } = listed(d, { repository_id: id, kinds: ['function'], include_workspace: true })
    expect(rows.filter((r) => r.group === 'reachable_only_by').length).toBe(6)
    expect(env.limitations.some((l) => l.includes('is in no workspace'))).toBe(true)
    expect(env.limitations.some((l) => l.startsWith('include_workspace read no other member'))).toBe(true)
  }, 300000)

  it('FR9686 FR9687 an endpoint another member calls through an http_route link is used; one no member calls stays reachable_only_by framework', () => {
    const d = tmpDir(), run = (...a: string[]) => { const r = cli(['--data-dir', d, ...a]); expect(r.status, r.stderr).toBe(0); return r.stdout.trim() }
    const api = repo({ 'package.json': pkg('fx-api'), 'tsconfig.json': TSCONFIG, 'src/app.ts': "import { Hono } from 'hono'\nconst app = new Hono()\napp.get('/rates/:id', (c) => c.json(1))\napp.get('/orphans/:id', (c) => c.json(2))\nexport default app\n" })
    const client = repo({ 'package.json': pkg('fx-client'), 'tsconfig.json': TSCONFIG, 'src/load.ts': 'export function load() { return fetch("/rates/1") }\n' })
    run('init')
    const apiId = run('repo', 'add', api, '--name', 'api'); run('repo', 'add', client, '--name', 'client')
    run('index', api); run('index', client)
    run('workspace', 'add', 'edge', api, client); run('workspace', 'link', 'edge')
    const names = (input: Record<string, unknown>) => listed(d, { repository_id: apiId, kinds: ['endpoint'], ...input }).rows.map((r) => [r.name, r.group, r.by])
    expect(names({})).toEqual([['GET rates/{id}', 'reachable_only_by', 'framework'], ['GET orphans/{id}', 'reachable_only_by', 'framework']])
    expect(names({ include_workspace: true })).toEqual([['GET orphans/{id}', 'reachable_only_by', 'framework']])
  }, 300000)
})
