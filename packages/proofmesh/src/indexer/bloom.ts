// The content index of search_sources (#1165): per indexed file, a Bloom filter over the trigrams of its lower-cased text. A
// query's trigrams all present is necessary for a match, never sufficient, so the scan of the candidates stays the source of truth.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { inOnly, onlyArgs } from './only.js'

const K = 3

/** The distinct three-code-unit substrings of a text. */
function trigrams(text: string): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i + 3 <= text.length; i++) out.add(text.slice(i, i + 3))
  return out
}

function positions(gram: string, bits: number): number[] {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9
  for (let i = 0; i < 3; i++) { const c = gram.charCodeAt(i); h1 = Math.imul(h1 ^ c, 0x01000193); h2 = Math.imul(h2 + c, 0x85ebca6b) ^ (h2 >>> 13) }
  h2 |= 1
  return Array.from({ length: K }, (_, i) => ((h1 + Math.imul(i, h2)) >>> 0) & (bits - 1))
}

/** The filter of a text: a power of two of bytes holding about 12 to 24 bits per distinct trigram, 16 B to 256 KiB. */
export function buildBloom(text: string): Buffer {
  const grams = trigrams(text.toLowerCase())
  let bytes = 16
  while (bytes < grams.size * 1.5 && bytes < 1 << 18) bytes *= 2
  const out = Buffer.alloc(bytes)
  for (const g of grams) for (const p of positions(g, bytes * 8)) out[p >> 3]! |= 1 << (p & 7)
  return out
}

/** The trigrams of a query, lower-cased; undefined when it is shorter than three characters and so narrows nothing. */
export function queryGrams(needle: string): string[] | undefined {
  const grams = trigrams(needle.toLowerCase())
  return grams.size ? [...grams] : undefined
}

export const mayContain = (bloom: Buffer, grams: string[]): boolean => grams.every((g) => positions(g, bloom.length * 8).every((p) => (bloom[p >> 3]! & (1 << (p & 7))) !== 0))

/** Writes the filter of each indexed file that has none, and drops those of files no longer indexed; `only` restricts the files written (a patch). */
export function fillBlooms(db: Database.Database, store: EvidenceStore, only?: Set<string>): void {
  // A patch has removed the filters of the files it rewrote, and every other file is indexed as in the snapshot it copied (#625).
  if (!only) db.exec("delete from content_bloom where file_id not in (select id from file where disposition = 'indexed' and content_hash is not null)")
  const files = (db.prepare(`select id, content_hash from file where disposition = 'indexed' and content_hash is not null${inOnly(only)} and not exists (select 1 from content_bloom b where b.file_id = file.id) order by id`).all(...onlyArgs(only)) as Array<{ id: string; content_hash: string }>)
  const put = db.prepare('insert into content_bloom (file_id, bloom) values (?, ?)')
  db.transaction(() => {
    for (const f of files) { const content = store.read(f.content_hash); if (content) put.run(f.id, buildBloom(content.toString('utf8')).toString('base64')) }
  })()
}
