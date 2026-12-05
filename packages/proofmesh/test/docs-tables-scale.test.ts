import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { cli, tmpDir, tool } from './helpers.js'

const put = (repo: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text) }
const TABLES = 200, FILES = 1000

/**
 * The shape the large repositories have and small ones lack: hundreds of migrated tables in a snapshot with many relationships. Each table
 * was one get_table_reach call, which opened the snapshot again and folded every migration of it, so the docs took time in tables times size (#1122).
 * FR11113: FR11110 to FR11112 are each traced in policy/traceability.json and have a line in CHANGELOG.md.
 */
describe('FR11110 FR11111 FR11112 proofmesh docs on many tables', () => {
  let d: string, repo: string, out: string, docsMs: number
  beforeAll(() => {
    repo = tmpDir('pm-docs-tables-'); d = tmpDir(); out = tmpDir('pm-docs-tables-out-')
    for (let i = 0; i < TABLES; i++) put(repo, `db/migration/V${i + 1}__ledger_${i}.sql`, `CREATE TABLE ledger_${i} (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL);\nCREATE INDEX ix_ledger_${i} ON ledger_${i} (label);\n`)
    for (let i = 0; i < FILES; i++) {
      const imports = Array.from({ length: 20 }, (_, k) => (i + k + 1) % FILES).map((j) => `import { f${j} } from '../../m${j % 20}/src/f${j}'`).join('\n')
      put(repo, `m${i % 20}/src/f${i}.ts`, `${imports}\nexport function f${i}(): number { return ${i} }\n`)
    }
    put(repo, 'tsconfig.json', '{"compilerOptions":{"strict":true},"include":["**/*.ts"]}\n')
    put(repo, 'package.json', '{"name":"ledgerapp","version":"1.0.0"}\n')
    expect(cli(['--data-dir', d, 'init']).status).toBe(0)
    expect(cli(['--data-dir', d, 'repo', 'add', repo]).status).toBe(0)
    const indexed = cli(['--data-dir', d, 'index', repo])
    expect(indexed.status, indexed.stderr).toBe(0)
    const started = Date.now()
    const r = cli(['--data-dir', d, 'docs', repo, '--out', out])
    docsMs = Date.now() - started
    expect(r.status, r.stderr).toBe(0)
  }, 600000)

  it('FR11110 lists every table with its schema without a get_table_reach call a table, in less time than the calls a tenth of them took', () => {
    const api = fs.readFileSync(path.join(out, 'api.md'), 'utf8')
    expect(api.match(/^- table `ledger_\d+` declared at `db\/migration\/V\d+__ledger_\d+\.sql:1`$/gm)).toHaveLength(TABLES)
    expect(api).toContain('  - column `label` `VARCHAR(40)` not null at `db/migration/V8__ledger_7.sql:1`')
    expect(api).toContain('  - index `ix_ledger_7` on `label` at `db/migration/V8__ledger_7.sql:2`')
    const catalog = new Database(path.join(d, 'catalog.db'), { readonly: true })
    try { expect((catalog.prepare("select count(*) as n from query_record where tool = 'get_table_reach'").get() as { n: number }).n).toBe(0) } finally { catalog.close() }
    // What the docs did before: a tool call a table. A tenth of them, here, took longer than the whole docs does now.
    const started = Date.now()
    for (let i = 0; i < TABLES / 10; i++) tool(d, 'get_table_reach', { table: `ledger_${i}` })
    const perTableMs = (Date.now() - started) / (TABLES / 10)
    console.log(`docs ${docsMs} ms for ${TABLES} tables; get_table_reach ${perTableMs.toFixed(0)} ms a call`)
    expect(docsMs).toBeLessThan(perTableMs * TABLES / 2)
  })

  it('FR11112 get_table_reach folds the table from its migrations as before', () => {
    const t = (tool(d, 'get_table_reach', { table: 'ledger_7', envelope: 'full' }).data as { tables: Array<{ schema: { columns: Array<{ name: string; nullable: boolean | null }>; indexes: Array<{ name: string }>; timeline: unknown[] } }> }).tables[0]!
    expect(t.schema.columns.map((c) => [c.name, c.nullable])).toEqual([['id', false], ['label', false]])
    expect(t.schema.indexes.map((i) => i.name)).toEqual(['ix_ledger_7'])
    expect(t.schema.timeline).toHaveLength(4)
  })

  it('FR11111 counts the area dependencies over every import, the first site of each cited', () => {
    const arch = fs.readFileSync(path.join(out, 'architecture.md'), 'utf8')
    expect(arch).toContain('- `m0/src` depends on `m1/src` through 50 imports sites, the first at `m0/src/f0.ts:1`\n')
    expect(arch).toContain('- `m0/src` depends on `m10/src` through 50 imports sites, the first at `m0/src/f0.ts:10`\n')
  })
})
