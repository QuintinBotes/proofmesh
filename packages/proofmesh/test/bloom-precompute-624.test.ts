import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { EvidenceStore } from '../src/evidence/store.js'
import { buildBloom, fillBlooms, precomputeBlooms } from '../src/indexer/bloom.js'

// #624 FR11760 to FR11763: the content filters are built with numeric trigrams, and while the adapters load, not at the search-term stage.
/** The filter as #1165 first built it, from sliced string trigrams: the bytes buildBloom must keep. */
function reference(text: string): Buffer {
  const grams = new Set<string>(), lower = text.toLowerCase()
  for (let i = 0; i + 3 <= lower.length; i++) grams.add(lower.slice(i, i + 3))
  let bytes = 16
  while (bytes < grams.size * 1.5 && bytes < 1 << 18) bytes *= 2
  const out = Buffer.alloc(bytes)
  for (const g of grams) {
    let h1 = 0x811c9dc5, h2 = 0x9e3779b9
    for (let i = 0; i < 3; i++) { const c = g.charCodeAt(i); h1 = Math.imul(h1 ^ c, 0x01000193); h2 = Math.imul(h2 + c, 0x85ebca6b) ^ (h2 >>> 13) }
    h2 |= 1
    for (let i = 0; i < 3; i++) { const p = ((h1 + Math.imul(i, h2)) >>> 0) & (bytes * 8 - 1); out[p >> 3]! |= 1 << (p & 7) }
  }
  return out
}

const stagingDb = () => {
  const db = new Database(':memory:')
  db.exec("create table file (id text primary key, content_hash text, disposition text); create table content_bloom (file_id text primary key, bloom text not null)")
  return db
}
const countingStore = (contents: Record<string, string>) => {
  const reads: string[] = []
  return { reads, store: { read: (h: string) => { reads.push(h); return contents[h] === undefined ? undefined : Buffer.from(contents[h]) } } as unknown as EvidenceStore }
}

describe('FR11760 FR11761 FR11762 #624 content filters off the critical path', () => {
  it('FR11760 buildBloom gives the bytes of the string-trigram filter, for ASCII, accented, astral, high code units and short texts', () => {
    const texts = ['', 'ab', 'abc', 'export const LABEL = "Total Due"\n'.repeat(200), 'Ünïcode Straße İstanbul', 'emoji 😀😀 and 𝒳𝒴', '￿￾耀abc', 'x'.repeat(100000) + Array.from({ length: 5000 }, (_, i) => String.fromCharCode(i * 13)).join('')]
    for (const t of texts) expect(buildBloom(t).equals(reference(t))).toBe(true)
  })

  it('FR11761 fillBlooms writes a filter built ahead by content hash without reading the file again, and builds the rest as before', async () => {
    const contents = { h1: 'export function addAmounts(a, b) { return a + b }', h2: 'const unrelated = 1' }
    const { reads, store } = countingStore(contents)
    const ready = await precomputeBlooms(['h1', 'h1'], store.read.bind(store), new Promise(() => {}))
    expect([...ready.keys()]).toEqual(['h1'])
    expect(reads).toEqual(['h1'])
    const db = stagingDb()
    db.exec("insert into file values ('f1', 'h1', 'indexed'), ('f2', 'h2', 'indexed')")
    fillBlooms(db, store, undefined, ready)
    expect(reads).toEqual(['h1', 'h2'])
    const rows = db.prepare('select file_id, bloom from content_bloom order by file_id').all() as Array<{ file_id: string; bloom: string }>
    expect(rows).toEqual([{ file_id: 'f1', bloom: buildBloom(contents.h1).toString('base64') }, { file_id: 'f2', bloom: buildBloom(contents.h2).toString('base64') }])
  })

  it('FR11762 precomputeBlooms stops at its next slice once the adapters have answered, leaving the rest to fillBlooms', async () => {
    const { reads, store } = countingStore({ h1: 'abc', h2: 'def' })
    // Each read takes longer than a 2 ms slice, so the loop yields after the first file and sees `until` settled.
    const slow = (h: string) => { const end = performance.now() + 3; while (performance.now() < end); return store.read(h) }
    expect([...(await precomputeBlooms(['h1', 'h2'], slow, Promise.resolve())).keys()]).toEqual(['h1'])
    expect(reads).toEqual(['h1'])
  })
})
