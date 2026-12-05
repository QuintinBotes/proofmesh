import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { indexRepository } from '../src/indexer/coordinator.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { indexedRepo, tmpDir, withSnapshot } from './helpers.js'

// #625 FR11227 to FR11229: a one-file patch reads the rows of the files and passes it rewrites through indexes, not by reading every row of the
// evidence, citation and assertion tables, whose size is the repository's.
const FILES: Record<string, string> = {
  'src/core.ts': '/** Adds. See {@link twice}. */\nexport function add(a: number, b: number): number { return a + b }\nexport function twice(n: number): number { return add(n, n) }\n',
  'src/env.ts': "export const mode = process.env.APP_MODE ?? 'dev'\n",
  'src/leaf.ts': "import { add } from './core'\nexport function leaf(): number { return add(1, 2) }\n",
  'README.md': '# demo\n\nSee [core](src/core.ts).\n',
}
const BIG = ['evidence', 'assertion', 'assertion_evidence']
// The row-link checks read whole tables by design, on a thread beside the stages that follow (#625).
const WHOLE_ON_THREAD = [/source_kind = 'symbol' and not exists/, /target_kind = 'symbol' and not exists/]

/** Every statement the host prepares or runs during `fn`, on any database. */
async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const seen = new Set<string>()
  const proto = Database.prototype as unknown as Record<'prepare' | 'exec', (this: Database.Database, sql: string) => unknown>
  const prepare = proto.prepare, exec = proto.exec
  proto.prepare = function (sql) { seen.add(sql); return prepare.call(this, sql) }
  proto.exec = function (sql) { for (const s of sql.split(/;\s*(?=\w)/)) seen.add(s); return exec.call(this, sql) }
  try { await fn() } finally { proto.prepare = prepare; proto.exec = exec }
  return [...seen]
}

describe('FR11227 FR11228 #625 a patch reads the large tables through their indexes', () => {
  it('FR11227 the format is 0.22 or later, whose snapshot indexes evidence by file and producer, citations by evidence and assertions by producer and overload evidence', async () => {
    expect(FORMAT_VERSION >= '0.22').toBe(true)
    const { dataDir } = await indexedRepo(FILES)
    const names = withSnapshot(dataDir, (db) => db.prepare("select name from sqlite_master where type = 'index' and name not like 'sqlite_%' order by name").pluck().all() as string[])
    expect(names).toEqual(expect.arrayContaining(['assertion_by_adapter', 'assertion_evidence_by_evidence', 'assertion_overload_declaration', 'assertion_overload_use', 'evidence_by_extractor', 'evidence_by_file']))
  }, 120000)

  it('FR11228 no statement of a one-file patch reads every row of evidence, assertion or assertion_evidence', async () => {
    const { repo, dataDir, repoId } = await indexedRepo(FILES)
    fs.appendFileSync(path.join(repo, 'src/leaf.ts'), 'export function leaf2(): number { return 2 }\n')
    const sql = await statements(() => indexRepository(dataDir, repoId))
    let planned = 0
    // Planned as on a large repository: the statistics of these few rows would make reading every row the cheaper plan.
    const file = path.join(tmpDir('pm-plan-'), 'snap.db')
    withSnapshot(dataDir, (db) => fs.copyFileSync(db.name, file))
    fs.chmodSync(file, 0o600)
    const empty = new Database(file)
    empty.exec('delete from sqlite_stat1')
    empty.close()
    const db = new Database(file, { readonly: true })
    const scans = (() => {
      const found: string[] = []
      for (const s of sql) {
        if (!BIG.some((t) => new RegExp(`\\b${t}\\b`).test(s)) || WHOLE_ON_THREAD.some((r) => r.test(s)) || /^\s*(create|insert into \w+ \(|drop|pragma)/i.test(s)) continue
        let plan: string[]
        // Parameters are planned as nulls; a statement on a temporary table the patch dropped is not planned.
        try { plan = (db.prepare(`explain query plan ${s.replace(/\?|[@$:]\w+/g, 'null')}`).all() as Array<{ detail: string }>).map((r) => r.detail); planned++ } catch { continue }
        // A table read whole is named, or aliased, in a SCAN without an index.
        const aliases = new Map<string, string>([...s.matchAll(/\b(evidence|assertion_evidence|assertion)\s+(?:as\s+)?(\w+)/gi)].map((m) => [m[2]!, m[1]!]))
        for (const d of plan) {
          const m = /^SCAN (\w+)(?! USING (?:COVERING )?INDEX)/.exec(d)
          const table = m && (BIG.includes(m[1]!) ? m[1] : aliases.get(m[1]!))
          if (table && BIG.includes(table)) found.push(`${table}: ${s.replace(/\s+/g, ' ').slice(0, 160)}`)
        }
      }
      return found
    })()
    db.close()
    // The edit was patched, not built whole.
    expect(sql.some((s) => s.startsWith('insert into patch_candidate'))).toBe(true)
    expect(planned).toBeGreaterThan(20)
    expect(scans).toEqual([])
  }, 120000)

  it('FR11229 the changelog names the change and the compatibility table names format 0.22 and its indexes', () => {
    const root = path.join(import.meta.dirname, '..', '..', '..')
    expect(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')).toMatch(/FR11227 to FR11229; snapshot format 0\.22/)
    expect(fs.readFileSync(path.join(root, 'COMPATIBILITY.md'), 'utf8')).toMatch(/0\.22 adds six indexes .*evidence_by_file/)
  })
})
