import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { EvidenceStore } from '../src/evidence/store.js'
import { fillTerms, precomputeTerms, termsKey } from '../src/indexer/terms.js'
import { tmpDir } from './helpers.js'

const TEXT = (i: number) => `// The ${i}th loader\nexport class HttpRequestLoader${i} { load_items(itemCount: number) { return 'fetch ${i}' } }\n`

/** A store holding n files, and a database with their rows indexed, as a whole build has them at the search-term stage. */
function setup(n: number) {
  const store = new EvidenceStore(tmpDir())
  const files = Array.from({ length: n }, (_, i) => ({ id: `file_${i}`, path: `src/f${i}.ts`, hash: store.put(Buffer.from(TEXT(i))) }))
  const db = new Database(':memory:')
  db.exec(`create table file (id text primary key, path text, content_hash text, disposition text);
    create table term (term text not null, file_id text not null, lines text not null, primary key (term, file_id)) without rowid;
    create table term_file (file_id text primary key, terms integer not null) without rowid`)
  for (const f of files) db.prepare("insert into file values (?, ?, ?, 'indexed')").run(f.id, f.path, f.hash)
  return { store, files, db }
}
const rows = (db: Database.Database) => ({ term: db.prepare('select * from term order by term, file_id').all(), files: db.prepare('select * from term_file order by file_id').all() })

describe('FR11014 to FR11016: search terms are worked out while the adapters load the project (#624)', () => {
  it('FR11014, FR11015: terms worked out ahead give the rows of working them out at the stage, and the store is not read for them again', async () => {
    const ahead = setup(30), plain = setup(30)
    const ready = await precomputeTerms(ahead.files, (h) => ahead.store.read(h), new Promise(() => {}))
    expect(ready.size).toBe(30)
    let reads = 0
    const counting = Object.assign(Object.create(ahead.store) as EvidenceStore, { read: (h: string) => { reads++; return ahead.store.read(h) } })
    fillTerms(ahead.db, counting, undefined, undefined, ready)
    fillTerms(plain.db, plain.store)
    expect(reads).toBe(0)
    expect(ready.size).toBe(0)
    expect(rows(ahead.db)).toEqual(rows(plain.db))
    expect(rows(ahead.db).term.length).toBeGreaterThan(30)
  })

  it('FR11014: it lets the event loop run between files and stops once the adapters have loaded', async () => {
    const { files, store } = setup(3000)
    let loaded!: () => void
    const until = new Promise<void>((resolve) => { loaded = resolve })
    let reads = 0, readsAtTurn = -1
    setImmediate(() => { readsAtTurn = reads })
    const done = precomputeTerms(files, (h) => { reads++; return store.read(h) }, until)
    setTimeout(loaded, 5)
    const r = await done
    expect(readsAtTurn).toBeGreaterThan(0)
    expect(readsAtTurn).toBeLessThan(files.length)
    expect(r.size).toBeGreaterThan(0)
    expect(r.size).toBeLessThan(files.length)
    expect(r.has(termsKey(files[0]!.path, files[0]!.hash))).toBe(true)
  })

  it('FR11014: it stops past its byte budget', async () => {
    const { files, store } = setup(50)
    const r = await precomputeTerms(files, (h) => store.read(h), new Promise(() => {}), 1000)
    expect(r.size).toBeGreaterThan(0)
    expect(r.size).toBeLessThan(50)
  })
})
