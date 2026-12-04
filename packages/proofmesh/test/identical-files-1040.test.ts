import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cli, indexedDataDir, indexedRepo, withSnapshot } from './helpers.js'

// #1040: two files with the same bytes at different paths each keep their own facts.
const SAME = "import { makeContext } from '../lib/ctx'\nexport const WidgetContext = makeContext('WidgetContext')\n"
const files: Record<string, string> = {
  'package.json': '{"name":"dup"}\n', 'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
  'src/lib/ctx.ts': 'export const makeContext = (name: string) => ({ name })\n',
  'src/orders/CurrentWidgetContext.ts': SAME, 'src/invoices/CurrentWidgetContext.ts': SAME,
  'src/orders/use.ts': "import { WidgetContext } from './CurrentWidgetContext'\nexport const a = WidgetContext\n",
  'src/invoices/use.ts': "import { WidgetContext } from './CurrentWidgetContext'\nexport const b = WidgetContext\n",
}
/** The sites of calls to makeContext, as `path:line`. */
const inbound = (dataDir: string) => withSnapshot(dataDir, (db) => (db.prepare(`select f.path as p, e.start_line as l from assertion a join symbol t on t.id = a.target_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'calls' and t.qualified_name like '%:makeContext' order by f.path`).all() as Array<{ p: string; l: number }>).map((r) => `${r.p}:${r.l}`))
/** How many call rows are sited in each path. */
const outbound = (dataDir: string, p: string) => withSnapshot(dataDir, (db) => (db.prepare(`select count(*) as n from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'calls' and f.path = ?`).get(p) as { n: number }).n)
const WANT = ['src/invoices/CurrentWidgetContext.ts:2', 'src/orders/CurrentWidgetContext.ts:2']
const check = (dataDir: string) => {
  expect(inbound(dataDir)).toEqual(WANT)
  for (const w of WANT) expect(outbound(dataDir, w.split(':')[0]!)).toBe(1)
}

describe('#1040 identical files at different paths', () => {
  it('FR10670 FR10671 FR10672 FR10673 each copy has its own inbound call row and outbound call, cold and after one edit', async () => {
    const { repo, dataDir } = await indexedRepo(files)
    check(dataDir)
    fs.writeFileSync(path.join(repo, 'src/orders/use.ts'), files['src/orders/use.ts'] + 'export const c = 1\n')
    const r = cli(['--data-dir', dataDir, 'index', repo])
    expect(r.status, r.stderr).toBe(0)
    check(dataDir)
    check((await indexedDataDir(repo)).dataDir)
  }, 300000)
})
