// Module-federation shared entries in TS/JS object literals are defines_config rows (#1061; FR10770 to FR10775; FR10776 is the entries in policy/traceability.json and the CHANGELOG line).
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, indexedDataDir, tmpDir, withSnapshot } from './helpers.js'

let d: string
const rowsOf = (file: string) => withSnapshot(d, (db) => (db.prepare(`select x.module, x.name, e.start_line as line, a.detail from assertion a join external_symbol x on x.id = a.target_id
  join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'defines_config' and f.path = ? order by e.start_byte`).all(file) as Array<{ module: string; name: string; line: number; detail: string }>).map((r) => [r.module, r.name, r.line, JSON.parse(r.detail)]))
const caps = (file: string) => withSnapshot(d, (db) => (db.prepare('select capabilities from file where path = ?').get(file) as { capabilities: string }).capabilities)
const FILES: Record<string, string> = {
  'apps/host/module-federation.config.ts': "export default {\n  name: 'host',\n  shared: {\n    react: { singleton: true, eager: true },\n    'react-dom': { singleton: true },\n  },\n}\n",
  'apps/cart/webpack.config.js': "const { ModuleFederationPlugin } = require('webpack').container\nmodule.exports = { plugins: [new ModuleFederationPlugin({ name: 'cart', shared: { react: { import: false } } })] }\n",
  'apps/a/webpack.config.js': "const webpack = require('webpack')\nnew webpack.container.ModuleFederationPlugin({ shared: ['react', { vue: { singleton: true } }] })\n",
  'apps/b/rspack.config.ts': "import { ModuleFederationPlugin as MFP } from '@module-federation/enhanced/rspack'\nexport const p = new MFP({ shared: { lodash: '^4' } })\n",
  'apps/c/module-federation.config.js': "module.exports = { shared: { react: { singleton: true } } }\n",
  'apps/odd/module-federation.config.ts': "const base = {}\nconst v = '1'\nexport default { shared: { ...base, [v]: {}, v, react: { singleton: v, eager: true }, vue: v2() } }\n",
  'apps/none/other.ts': "export const shared = { react: { singleton: true } }\n",
}
const write = (repo: string) => {
  for (const [f, t] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t) }
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0)
}
beforeAll(async () => {
  const repo = fs.realpathSync(tmpDir('pm-fed-1061-'))
  write(repo)
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 600000)
const S = 'module_federation_shared'
describe('FR10770 FR10771 FR10772 FR10773 FR10774 shared entries of a TS/JS object literal, as written', () => {
  it('reads a default export and module.exports', () => {
    expect(rowsOf('apps/host/module-federation.config.ts')).toEqual([['module-federation', 'react', 4, { form: S, singleton: 'true', eager: 'true' }], ['module-federation', 'react-dom', 5, { form: S, singleton: 'true' }]])
    expect(rowsOf('apps/c/module-federation.config.js')).toEqual([['module-federation', 'react', 1, { form: S, singleton: 'true' }]])
  })
  it('reads the ModuleFederationPlugin argument, through require, a property path or an import alias', () => {
    expect(rowsOf('apps/cart/webpack.config.js')).toEqual([['module-federation', 'react', 2, { form: S, import: 'false' }]])
    expect(rowsOf('apps/a/webpack.config.js').map((r) => [r[1], r[3]])).toEqual([['react', { form: S }], ['vue', { form: S, singleton: 'true' }]])
    expect(rowsOf('apps/b/rspack.config.ts').map((r) => [r[1], r[3]])).toEqual([['lodash', { form: S }]])
  })
  it('FR10774 a spread, computed key, shorthand, identifier value or call is a partial coverage, and no guessed value', () => {
    expect(rowsOf('apps/odd/module-federation.config.ts').map((r) => [r[1], r[3]])).toEqual([['react', { form: S, eager: 'true' }]])
    expect(caps('apps/odd/module-federation.config.ts')).toContain('"framework":"partial"')
    expect(caps('apps/host/module-federation.config.ts')).not.toContain('"framework":"partial"')
  })
  it('a file that is no federation config gives no facts', () => expect(rowsOf('apps/none/other.ts')).toEqual([]))
})

describe('FR10775 a one-edit index of a federation config seals what a clean index seals', () => {
  it('replays the unchanged files and re-reads the edited one', () => {
    const home = tmpDir('pm-home-'), run = (dd: string, ...a: string[]) => cli(['--data-dir', dd, ...a], { HOME: home })
    const fresh = (repo: string) => { const x = tmpDir(); for (const a of [['init'], ['repo', 'add', repo]]) expect(run(x, ...a).status).toBe(0); return x }
    const index = (x: string, repo: string) => { const r = run(x, 'index', repo); expect(r.status, r.stderr).toBe(0); return /snapshot (snap_\w+) published/.exec(r.stdout)![1]! }
    const repo = fs.realpathSync(tmpDir('pm-fed-edit-'))
    write(repo)
    const inc = fresh(repo), base = index(inc, repo)
    const f = path.join(repo, 'apps/host/module-federation.config.ts')
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('eager: true', 'eager: false'))
    const next = index(inc, repo), clean = fresh(repo)
    expect(index(clean, repo)).toBe(next)
    expect(next).not.toBe(base)
    const dump = (x: string, id: string) => run(x, 'debug', 'dump', '--normalized', id).stdout
    expect(dump(inc, next)).toBe(dump(clean, next))
    expect(dump(inc, next)).toContain(String.raw`\"eager\":\"false\"`)
  }, 300000)
})
