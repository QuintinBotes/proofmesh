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
  // Each trigram as one number (three 16-bit code units in 48 bits, exact in a double), not a sliced string: the same filter at a
  // fraction of the cost, since the cold index builds one per file on its critical path (#624).
  const lower = text.toLowerCase(), grams = new Set<number>()
  for (let i = 0; i + 3 <= lower.length; i++) grams.add(lower.charCodeAt(i) * 4294967296 + lower.charCodeAt(i + 1) * 65536 + lower.charCodeAt(i + 2))
  let bytes = 16
  while (bytes < grams.size * 1.5 && bytes < 1 << 18) bytes *= 2
  const out = Buffer.alloc(bytes), mask = bytes * 8 - 1
  for (const g of grams) {
    let h1 = 0x811c9dc5, h2 = 0x9e3779b9
    for (let s = 2; s >= 0; s--) { const c = Math.floor(g / 65536 ** s) & 0xffff; h1 = Math.imul(h1 ^ c, 0x01000193); h2 = Math.imul(h2 + c, 0x85ebca6b) ^ (h2 >>> 13) }
    h2 |= 1
    for (let i = 0; i < K; i++) { const p = ((h1 + Math.imul(i, h2)) >>> 0) & mask; out[p >> 3]! |= 1 << (p & 7) }
  }
  return out
}

/** The trigrams of a query, lower-cased; undefined when it is shorter than three characters and so narrows nothing. */
export function queryGrams(needle: string): string[] | undefined {
  const grams = trigrams(needle.toLowerCase())
  return grams.size ? [...grams] : undefined
}

export const mayContain = (bloom: Buffer, grams: string[]): boolean => grams.every((g) => positions(g, bloom.length * 8).every((p) => (bloom[p >> 3]! & (1 << (p & 7))) !== 0))

/**
 * Builds the filters of files by content hash while the host has nothing else to do: while the adapters load the project (#624), as
 * precomputeTerms does, in slices of about 2 ms; it stops when `until` settles or past `maxBytes` of text, and fillBlooms builds the rest.
 */
export async function precomputeBlooms(hashes: string[], read: (hash: string) => Buffer | undefined, until: Promise<unknown>, maxBytes = 32 * 1024 * 1024): Promise<Map<string, string>> {
  const ready = new Map<string, string>()
  let settled = false, bytes = 0, slice = performance.now()
  until.then(() => { settled = true }, () => { settled = true })
  for (const h of hashes) {
    if (settled || bytes > maxBytes) break
    const content = ready.has(h) ? undefined : read(h)
    if (!content) continue
    bytes += content.length
    ready.set(h, buildBloom(content.toString('utf8')).toString('base64'))
    if (performance.now() - slice >= 2) { await new Promise((resolve) => setImmediate(resolve)); slice = performance.now() }
  }
  return ready
}

/** Writes the filter of each indexed file that has none, and drops those of files no longer indexed; `only` restricts the files written (a patch). `ready` holds filters already built, by content hash. */
export function fillBlooms(db: Database.Database, store: EvidenceStore, only?: Set<string>, ready?: Map<string, string>): void {
  // A patch has removed the filters of the files it rewrote, and every other file is indexed as in the snapshot it copied (#625).
  if (!only) db.exec("delete from content_bloom where file_id not in (select id from file where disposition = 'indexed' and content_hash is not null)")
  const files = (db.prepare(`select id, content_hash from file where disposition = 'indexed' and content_hash is not null${inOnly(only)} and not exists (select 1 from content_bloom b where b.file_id = file.id) order by id`).all(...onlyArgs(only)) as Array<{ id: string; content_hash: string }>)
  const put = db.prepare('insert into content_bloom (file_id, bloom) values (?, ?)')
  db.transaction(() => {
    for (const f of files) {
      const known = ready?.get(f.content_hash), content = known ? undefined : store.read(f.content_hash)
      if (known || content) put.run(f.id, known ?? buildBloom(content!.toString('utf8')).toString('base64'))
    }
  })()
}
