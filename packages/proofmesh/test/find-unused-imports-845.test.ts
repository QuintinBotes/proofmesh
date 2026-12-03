import type Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { findUnused } from '../src/query/structure.js'
import { registerTestFilter } from '../src/query/tests.js'
import { indexedRepo, tool, withSnapshot } from './helpers.js'

// #845: a C# `using` imports every file of a namespace, so a large repository holds millions of import edges; find_unused read them all in
// one query before its first deadline check. Here a repository without a package.json, whose files import each other. FR9027 is the
// traceability entry and changelog line.
const files: Record<string, string> = {
  'tsconfig.json': '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true }, "include": ["src"] }',
  'src/used.ts': 'export function used(): number { return 1 }\n',
  'src/user.ts': "import { used } from './used'\nexport function main(): number { return used() }\n",
  'src/helper.ts': 'export function helper(): number { return 3 }\n',
  'src/test/helper.test.ts': "import { helper } from '../helper'\nexport const t = helper()\n",
  'src/lonely.ts': 'export function lonely(): number { return 2 }\n',
}
let d: string
beforeAll(async () => { ({ dataDir: d } = await indexedRepo(files)) }, 120000)

/** Runs findUnused on the snapshot and returns the SQL of every statement it prepared that reads import assertions. */
function importReads(o: Partial<Parameters<typeof findUnused>[2]> = {}) {
  return withSnapshot(d, (db) => {
    registerTestFilter(db)
    const seen: string[] = [], prepare = db.prepare.bind(db)
    const spied = Object.assign(Object.create(db) as Database.Database, { prepare: (sql: string) => { if (sql.includes("a.type = 'imports'")) seen.push(sql); return prepare(sql) } })
    const result = findUnused(spied, new EvidenceStore(d), { kinds: ['function', 'module'], topLevelOnly: true, includeTests: false, includeGenerated: false, ...o })
    return { seen, result }
  })
}

describe('FR9024 FR9025 find_unused reads import edges one file at a time, between deadline checks (#845)', () => {
  it('FR9024 without a package manifest no import edge is read for the public surface, and every import read is of one file\'s importers', () => {
    const { seen } = importReads()
    expect(seen.length).toBeGreaterThan(0)
    for (const sql of seen) expect(sql).toContain('a.target_id = @file')
  })

  it('FR9025 the module check stops at a deadline that has passed, and the answer is otherwise unchanged: a module only a test imports is reachable only by test', () => {
    expect(importReads({ kinds: ['module'], deadline: Date.now() - 1 }).result.stopped).toBe(true)
    const rows = tool(d, 'find_unused', { path_prefix: 'src', kinds: ['module', 'function'], limits: { max_rows: 100 } }).data.symbols as Array<{ path: string; kind: string; group: string; by?: string }>
    const modules = Object.fromEntries(rows.filter((r) => r.kind === 'module').map((r) => [r.path, r.by ? `${r.group}:${r.by}` : r.group]))
    expect(modules).toEqual({ 'src/helper.ts': 'reachable_only_by:test', 'src/lonely.ts': 'unused', 'src/user.ts': 'unused' })
  })
})
