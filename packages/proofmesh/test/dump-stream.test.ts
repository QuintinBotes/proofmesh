import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { normalizedDump, normalizedDumpChunks, openSnapshot } from '../src/meshstore/snapshot.js'
import { Catalog } from '../src/meshstore/catalog.js'
import { cli, indexedDataDir } from './helpers.js'

const memory = () => {
  const db = new Database(':memory:')
  db.exec('create table meta(key text primary key, value text); create table b(x, y); create table a(id integer primary key, v text); create virtual table symbol_fts using fts5(symbol_id, name, qualified_name)')
  return db
}

// FR8400 to FR8403: `debug dump --normalized` writes the dump in chunks, so its memory does not grow with the snapshot, and the bytes are those of the one-string dump.
describe('FR8400 the normalized dump is the same lines, tables by name and rows by key', () => {
  it('writes a table without a primary key ordered by all its columns, leaves out meta, and ends with the symbol_fts rows', () => {
    const db = memory()
    db.exec(`insert into meta values ('k', 'v'); insert into a values (2, 'two'), (1, 'one'); insert into b values (2, 'x'), (1, 'z'), (1, 'y');
      insert into symbol_fts values ('s2', 'beta', 'N.beta'), ('s1', 'alpha', 'N.alpha')`)
    expect(normalizedDump(db)).toBe([
      '{"table":"a","row":{"id":1,"v":"one"}}', '{"table":"a","row":{"id":2,"v":"two"}}',
      '{"table":"b","row":{"x":1,"y":"y"}}', '{"table":"b","row":{"x":1,"y":"z"}}', '{"table":"b","row":{"x":2,"y":"x"}}',
      '{"table":"symbol_fts","row":{"symbol_id":"s1","name":"alpha","qualified_name":"N.alpha"}}', '{"table":"symbol_fts","row":{"symbol_id":"s2","name":"beta","qualified_name":"N.beta"}}', '',
    ].join('\n'))
  })
  it('is one newline for a snapshot with no rows', () => {
    expect(normalizedDump(memory())).toBe('\n')
  })
})

describe('FR8401 the dump is produced in chunks of about 64 KiB', () => {
  it('yields many chunks, each ending on a line and none more than a line past 64 KiB, that join to the whole dump', () => {
    const db = memory()
    const insert = db.prepare('insert into a values (?, ?)')
    db.transaction(() => { for (let i = 0; i < 3000; i++) insert.run(i, 'v'.repeat(100)) })()
    const chunks = [...normalizedDumpChunks(db)]
    expect(chunks.length).toBeGreaterThan(4)
    for (const c of chunks) { expect(c.endsWith('\n')).toBe(true); expect(c.length).toBeLessThan(65536 + 200) }
    expect(chunks.join('')).toBe(normalizedDump(db))
    expect(chunks.join('').split('\n').length).toBe(3001)
  })
})

describe('FR8402 the command streams the dump to its output', () => {
  it('prints the bytes of the one-string dump of an indexed fixture and exits cleanly', async () => {
    const { dataDir, snapshotId } = await indexedDataDir()
    const catalog = Catalog.open(dataDir)
    let expected: string
    try { const db = openSnapshot(catalog, catalog.snapshot(snapshotId)!); try { expected = normalizedDump(db) } finally { db.close() } } finally { catalog.close() }
    const r = cli(['--data-dir', dataDir, 'debug', 'dump', '--normalized', snapshotId])
    expect(r.status).toBe(0)
    expect(r.stdout.length).toBeGreaterThan(1000)
    expect(r.stdout).toBe(expected)
  })
})
