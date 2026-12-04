import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { checkBoundaries } from '../src/query/boundaries.js'
import { parsePolicy } from '../src/query/boundary-policy.js'
import { indexedDataDir, tmpDir } from './helpers.js'

const N = 40
const policy = parsePolicy({ source: 'rules.yaml', document: 'schema_version: "0.1"\nareas: { a: src/a/**, b: src/b/** }\nrules:\n  - { name: a-no-b, from: a, deny: [b] }\n' })
let db: Database.Database

describe('FR10920 FR10921 FR10922 boundary check cost and budget (#1096)', () => {
  beforeAll(async () => {
    // One project with N dependencies and N module files: the old package query read N x N rows.
    const repo = tmpDir()
    fs.mkdirSync(path.join(repo, 'src/a'), { recursive: true }); fs.mkdirSync(path.join(repo, 'src/b'))
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scale', version: '1.0.0', dependencies: Object.fromEntries(Array.from({ length: N }, (_, i) => ['dep' + i, '1.0.0'])) }))
    for (let i = 0; i < N; i++) fs.writeFileSync(path.join(repo, `src/a/f${i}.ts`), `import 'dep${i}'\nexport const v${i} = ${i}\n`)
    fs.writeFileSync(path.join(repo, 'src/b/y.ts'), 'export const y = 1\n')
    fs.writeFileSync(path.join(repo, 'src/a/x.ts'), "import { y } from '../b/y'\nexport const x = y\n")
    const index = await indexedDataDir(repo)
    db = new Database(path.join(index.dataDir, 'snapshots', `${index.snapshotId}.db`), { readonly: true })
  })

  it('reads rows in proportion to the graph, not projects x modules x packages', () => {
    let rows = 0
    const prepare = db.prepare.bind(db)
    const counted = Object.assign(Object.create(db) as Database.Database, {
      prepare: (sql: string) => {
        const st = prepare(sql), iterate = st.iterate.bind(st), all = st.all.bind(st)
        return Object.assign(st, {
          iterate: function* (...args: unknown[]) { for (const r of iterate(...args)) { rows++; yield r } },
          all: (...args: unknown[]) => { const r = all(...args); rows += r.length; return r },
        })
      },
    })
    const result = checkBoundaries(counted, policy)
    expect(result.violations.map(v => [v.path, v.line, v.to.path])).toEqual([['src/a/x.ts', 1, 'src/b/y.ts'], ['src/a/x.ts', 2, 'src/b/y.ts']])
    const size = (db.prepare('select (select count(*) from file) + (select count(*) from symbol) + (select count(*) from assertion) as n').get() as { n: number }).n
    expect(size).toBeLessThan(N * N / 2)
    expect(rows).toBeLessThan(2 * size)
  })

  it('returns the violations found so far at the deadline when asked for a partial answer, and throws otherwise', () => {
    expect(checkBoundaries(db, policy, { deadline: Date.now() - 1, partial: true })).toMatchObject({ stopped: true, violations: [], total: 0 })
    expect(() => checkBoundaries(db, policy, { deadline: Date.now() - 1 })).toThrow(/BUDGET_EXCEEDED|exceeded timeout_ms/)
    expect(checkBoundaries(db, policy, { deadline: Date.now() + 60000, partial: true })).not.toHaveProperty('stopped')
  })
})
