import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { buildBloom, mayContain, queryGrams } from '../src/indexer/bloom.js'
import { indexRepository } from '../src/indexer/coordinator.js'
import { FORMAT_VERSION } from '../src/meshstore/snapshot.js'
import { searchSources } from '../src/query/sources.js'
import { indexedRepo, tmpDir, withSnapshot } from './helpers.js'

// #1165 FR11420 to FR11429: search_sources reads a content Bloom filter per file (format 0.23) and scans only the files that can match.
const FILES: Record<string, string> = {
  'src/core.ts': 'export function addAmounts(a: number, b: number): number { return a + b }\nexport const LABEL = "Total Due"\n',
  'src/leaf.ts': "import { addAmounts } from './core'\nexport function leaf(): number { return addAmounts(1, 2) }\n// TOTAL due soon\n",
  'src/other.ts': 'export const unrelated = 1\nexport const é = "Ünïcode Straße"\n',
  'README.md': '# demo\n\nThe total due is shown. Call addAmounts() to sum.\n',
}
const QUERIES = ['addAmounts', 'ADDAMOUNTS', 'total due', 'Total Due', 'zzz-nowhere', 'ab', 'ünïcode straße', '() => ', 'return a + b', '\n']

const search = (db: Database.Database, dataDir: string, text: string, caseSensitive: boolean) =>
  searchSources(db, new EvidenceStore(dataDir), { text, caseSensitive, maxRows: 1000, maxBytes: 1 << 20, deadline: Date.now() + 60000, fileOffset: 0 })

describe('FR11420 FR11421 FR11422 #1165 the content index', () => {
  it('FR11420 the format is 0.23 and its snapshot holds one filter per indexed file', async () => {
    expect(FORMAT_VERSION).toBe('0.23')
    const { dataDir } = await indexedRepo(FILES)
    const [filters, files] = withSnapshot(dataDir, (db) => [db.prepare('select count(*) from content_bloom').pluck().get(), db.prepare("select count(*) from file where disposition = 'indexed'").pluck().get()])
    expect(filters).toBe(files)
  }, 120000)

  it('FR11421 the answers of the index and of a forced full scan are identical, rows, files scanned and order', async () => {
    const { dataDir } = await indexedRepo(FILES)
    const copy = path.join(tmpDir('pm-full-'), 'snap.db')
    withSnapshot(dataDir, (db) => fs.copyFileSync(db.name, copy))
    fs.chmodSync(copy, 0o600)
    const full = new Database(copy)
    full.exec('drop table content_bloom')
    try {
      withSnapshot(dataDir, (db) => {
        let nonEmpty = 0
        for (const text of QUERIES) for (const cs of [false, true]) {
          const a = search(db, dataDir, text, cs)
          expect(a).toEqual(search(full, dataDir, text, cs))
          if (a.hits.length) nonEmpty++
        }
        expect(nonEmpty).toBeGreaterThan(8)
      })
    } finally { full.close() }
  }, 120000)

  it('FR11422 a text of under three characters is not narrowed, and a filter admits every text its file contains', () => {
    expect(queryGrams('ab')).toBeUndefined()
    const text = 'export function addAmounts() { return "Total Due" }\n'
    const bloom = buildBloom(text)
    for (const q of ['addAmounts', 'total due', 'TOTAL DUE', 'on addAm', ' }\n']) expect(mayContain(bloom, queryGrams(q)!)).toBe(true)
    expect(mayContain(bloom, queryGrams('qqqzzz')!)).toBe(false)
  })
})

describe('FR11423 FR11424 #1165 a one-edit index keeps the filter current', () => {
  it('FR11423 a patched edit and a removed file are answered from the new text', async () => {
    const { repo, dataDir, repoId } = await indexedRepo(FILES)
    const found = (text: string) => withSnapshot(dataDir, (db) => search(db, dataDir, text, false).hits.map((h) => h.path))
    expect(found('freshlyEditedMarker')).toEqual([])
    fs.appendFileSync(path.join(repo, 'src/leaf.ts'), 'export const freshlyEditedMarker = 1\n')
    const sql: string[] = []
    const proto = Database.prototype as unknown as Record<'prepare', (this: Database.Database, sql: string) => unknown>
    const prepare = proto.prepare
    proto.prepare = function (s) { sql.push(s); return prepare.call(this, s) }
    try { await indexRepository(dataDir, repoId) } finally { proto.prepare = prepare }
    // Patched, not built whole.
    expect(sql.some((s) => s.startsWith('insert into patch_candidate'))).toBe(true)
    expect(found('freshlyEditedMarker')).toEqual(['src/leaf.ts'])
    expect(found('Total Due')).toEqual(['src/core.ts', 'src/leaf.ts'])
    fs.rmSync(path.join(repo, 'src/core.ts'))
    await indexRepository(dataDir, repoId)
    expect(found('Total Due')).toEqual(['src/leaf.ts'])
    expect(withSnapshot(dataDir, (db) => db.prepare('select count(*) from content_bloom where file_id not in (select id from file)').pluck().get())).toBe(0)
  }, 120000)

  it('FR11424 the changelog and the compatibility table name the change', () => {
    const root = path.join(import.meta.dirname, '..', '..', '..')
    expect(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')).toMatch(/FR11420 to FR11424; snapshot format 0\.23/)
    expect(fs.readFileSync(path.join(root, 'COMPATIBILITY.md'), 'utf8')).toMatch(/0\.23 adds the `content_bloom` table/)
  })
})
