import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { mayContain, queryGrams } from '../indexer/bloom.js'

export type SourceHit = { path: string; line: number; text: string; symbol: { id: string; key: string; kind: string; qualified_name: string } | null }

/**
 * Lexical search over the captured text of indexed files, line by line, in path order, from the file at `fileOffset`. A
 * content Bloom filter per file (format 0.23, #1165) skips the files that cannot contain the text; the scan reads the content-addressed copies and stops at the row limit, the byte budget or the deadline.
 * A page holds whole files: a file whose hits do not fit is left for the next page, unless it alone overflows the page,
 * in which case its first hits are returned and `overflow` names it. `next_offset` is the file the next page starts at.
 */
export function searchSources(db: Database.Database, store: EvidenceStore, input: { text: string; caseSensitive: boolean; pathPrefix?: string; maxRows: number; maxBytes: number; deadline: number; fileOffset: number }): { hits: SourceHit[]; files_scanned: number; files_total: number; stopped: 'max_rows' | 'max_bytes' | 'timeout' | null; next_offset: number | null; overflow: string | null; hit_files: number[] } {
  const files = db.prepare("select id, path, content_hash from file where disposition = 'indexed' and content_hash is not null and (? is null or path like ? escape '\\') order by path")
    .all(input.pathPrefix ?? null, input.pathPrefix ? `${input.pathPrefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null) as Array<{ id: string; path: string; content_hash: string }>
  const needle = input.caseSensitive ? input.text : input.text.toLowerCase()
  const symbolsIn = db.prepare("select id, stable_key, kind, qualified_name, start_line, end_line from symbol where file_id = ? and kind <> 'module' order by (end_line - start_line), start_line")
  // The files whose filter admits every trigram of the text; undefined (every file is scanned) for a text under three characters or a snapshot before format 0.23.
  const grams = queryGrams(needle)
  let candidates: Set<string> | undefined
  if (grams && db.prepare("select 1 from sqlite_master where name = 'content_bloom'").get()) {
    candidates = new Set()
    for (const r of db.prepare("select file_id, bloom from content_bloom").iterate() as Iterable<{ file_id: string; bloom: string }>) if (mayContain(Buffer.from(r.bloom, 'base64'), grams)) candidates.add(r.file_id)
  }
  const hits: SourceHit[] = []
  /** The index of the file each hit came from, so a caller that drops hits can drop whole files and continue at the first dropped one. */
  const hitFiles: number[] = []
  const budget = input.maxBytes - 128
  let scanned = 0, bytes = 0
  const done = (stopped: 'max_rows' | 'max_bytes' | 'timeout' | null, next: number, overflow: string | null = null) => ({ hits, files_scanned: scanned, files_total: files.length, stopped, next_offset: next < files.length ? next : null, overflow, hit_files: hitFiles })
  for (let i = input.fileOffset; i < files.length; i++) {
    const f = files[i]!
    if (Date.now() > input.deadline) return done('timeout', i)
    if (candidates && !candidates.has(f.id)) { scanned++; continue }
    const content = store.read(f.content_hash)
    if (!content) { scanned++; continue }
    const text = content.toString('utf8')
    if (!(input.caseSensitive ? text : text.toLowerCase()).includes(needle)) { scanned++; continue }
    const symbols = symbolsIn.all(f.id) as Array<{ id: string; stable_key: string; kind: string; qualified_name: string; start_line: number; end_line: number }>
    const lines = text.split('\n')
    const fileHits: SourceHit[] = []
    let fileBytes = 0
    for (let ln = 0; ln < lines.length; ln++) {
      const line = lines[ln]!
      if (!(input.caseSensitive ? line : line.toLowerCase()).includes(needle)) continue
      const n = ln + 1
      const owner = symbols.find((s) => s.start_line <= n && n <= s.end_line)
      const hit: SourceHit = { path: f.path, line: n, text: line.trim().slice(0, 240), symbol: owner ? { id: owner.id, key: owner.stable_key, kind: owner.kind, qualified_name: owner.qualified_name } : null }
      const size = Buffer.byteLength(JSON.stringify(hit)) + 1
      const stopped = hits.length + fileHits.length >= input.maxRows ? 'max_rows' : bytes + fileBytes + size > budget ? 'max_bytes' : null
      if (stopped) {
        if (hits.length) return done(stopped, i)
        hits.push(...fileHits); hitFiles.push(...fileHits.map(() => i))
        scanned++
        return done(stopped, i + 1, f.path)
      }
      fileHits.push(hit)
      fileBytes += size
    }
    hits.push(...fileHits); hitFiles.push(...fileHits.map(() => i))
    bytes += fileBytes
    scanned++
  }
  return done(null, files.length)
}
