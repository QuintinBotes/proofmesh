// Configuration facts (#1061): package.json keys and module-federation shared entries of JSON configs are defines_config rows (FR10760 to FR10769).
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beforeAll, describe, expect, it } from 'vitest'
import { indexedDataDir, tmpDir, withSnapshot } from './helpers.js'

let d: string
type Row = { module: string; name: string; path: string; line: number; start: number; end: number; detail: Record<string, string> }
const rowsOf = (file: string) => withSnapshot(d, (db) => (db.prepare(`select x.module, x.name, f.path, e.start_line as line, e.start_byte as start, e.end_byte as end, a.detail from assertion a join external_symbol x on x.id = a.target_id
  join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'defines_config' and f.path = ? order by e.start_byte`).all(file) as Array<Omit<Row, 'detail'> & { detail: string }>).map((r) => ({ ...r, detail: JSON.parse(r.detail) })))
const coverage = (file: string) => withSnapshot(d, (db) => { const r = db.prepare('select disposition, disposition_detail, capabilities from file where path = ?').get(file) as { disposition: string; disposition_detail: string | null; capabilities: string }; return { status: r.disposition, detail: `${r.disposition_detail ?? ''} ${r.capabilities}` } })
const PKG = '{\n  "name": "host",\n  "federation": { "name": "host" },\n  "dependencies": { "react": "^18.0.0" }\n}\n'

beforeAll(async () => {
  const repo = fs.realpathSync(tmpDir('pm-config-1061-'))
  const put = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text) }
  put('apps/host/package.json', PKG)
  put('apps/bad/package.json', '{ "name": "bad", ')
  put('apps/list/package.json', '[1]\n')
  put('apps/cart/module-federation.config.json', '{ "name": "cart", "shared": { "react": { "import": false }, "react-dom": { "singleton": true, "eager": true }, "lodash": "^4", "x": { "singleton": {} } } }\n')
  put('apps/arr/module-federation.config.json', '{ "shared": ["react", { "vue": { "singleton": true } }] }\n')
  put('apps/odd/module-federation.config.json', '{ "shared": 5 }\n')
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0)
  ;({ dataDir: d } = await indexedDataDir(repo))
}, 600000)

describe('FR10760 FR10761 FR10762 a package.json key is a fact at its line and bytes', () => {
  it('records top-level keys and keys one level down, once each', () => {
    const rows = rowsOf('apps/host/package.json')
    expect(rows.map((r) => [r.module, r.name, r.line, r.detail.depth])).toEqual([
      ['package.json', 'name', 2, '1'], ['package.json', 'federation', 3, '1'], ['package.json', 'federation.name', 3, '2'], ['package.json', 'dependencies', 4, '1'], ['package.json', 'dependencies.react', 4, '2'],
    ])
    const text = Buffer.from(PKG)
    expect(text.subarray(rows[2]!.start, rows[2]!.end).toString()).toBe('"name": "host"')
  })
  it('FR10763 a package.json read in part gets a coverage disposition, and no keys', () => {
    expect(coverage('apps/bad/package.json').status).toBe('failed')
    expect(coverage('apps/list/package.json').status).toBe('failed')
    expect(rowsOf('apps/bad/package.json')).toEqual([])
  })
})

describe('FR10764 FR10765 FR10766 FR10767 a shared entry of a JSON federation config, as written', () => {
  it('records singleton, eager and import as written, and the array form without settings', () => {
    const f = 'apps/cart/module-federation.config.json'
    expect(rowsOf(f).map((r) => [r.module, r.name, r.line, r.detail])).toEqual([
      ['module-federation', 'react', 1, { form: 'module_federation_shared', import: 'false' }],
      ['module-federation', 'react-dom', 1, { form: 'module_federation_shared', singleton: 'true', eager: 'true' }],
      ['module-federation', 'lodash', 1, { form: 'module_federation_shared' }],
      ['module-federation', 'x', 1, { form: 'module_federation_shared' }],
    ])
    expect(rowsOf('apps/arr/module-federation.config.json').map((r) => [r.name, r.detail])).toEqual([['react', { form: 'module_federation_shared' }], ['vue', { form: 'module_federation_shared', singleton: 'true' }]])
  })
  it('FR10768 a value that is not a literal is a coverage disposition, never a guess', () => {
    expect(coverage('apps/cart/module-federation.config.json').detail).toContain('"symbols":"partial"')
    expect(coverage('apps/odd/module-federation.config.json').detail).toContain('"symbols":"partial"')
  })
})
