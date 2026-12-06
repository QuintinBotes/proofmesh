// The term index of concept search (FR581): the words of each indexed file, by line, filled at seal time from the captured text.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { inOnly, onlyArgs } from './only.js'

/** The version of the term extraction, part of snapshot identity: a change to it rebuilds the next index. */
export const TERMS_VERSION = 1

/** Function words of English prose, which say nothing about code; identifiers common in a repository are weighed down by their frequency instead. */
export const STOP_WORDS = new Set(('a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its me my no not of on or our she so than that the their them then there these they this those to us was we were what when where which who why will with would you your').split(' '))

/** An identifier or a word of prose: letters, digits, `_` and `$`, not starting with a digit. */
const TOKEN = /[\p{L}_$][\p{L}\p{N}_$]*/gu

/** The words of an identifier: camelCase, PascalCase, snake_case and kebab-case split, lower-cased (`HTTPRequestLoader` is http, request, loader). */
export function identifierWords(token: string): string[] {
  return token.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2').split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((w) => w.toLowerCase())
}

const isWord = (w: string) => w.length > 1 && !/^\p{N}+$/u.test(w) && !STOP_WORDS.has(w)

/**
 * The terms a token stands for: its words, and the whole identifier when it has several, its words joined (`RelationLoader` and
 * `relation_loader` are both `relationloader`), so a phrase finds it word by word and whole. Stop words, one letter and numbers are none.
 */
export function tokenTerms(token: string): string[] {
  const all = identifierWords(token)
  const words = all.filter(isWord)
  return all.length > 1 ? [...words, all.join('')] : words
}

export const textTerms = (text: string, memo?: Map<string, string[]>): string[] => (text.match(TOKEN) ?? []).flatMap(memo ? (t) => memoised(t, memo) : tokenTerms)

/**
 * A repository spells the same identifiers on line after line: each token's terms are worked out once per fill (#624). The parity
 * fixture's 4 MB of TypeScript has about 10,000 distinct tokens; the cap keeps the memo to a few MB on any repository.
 */
const MEMO_TOKENS = 50_000
function memoised(token: string, memo: Map<string, string[]>): string[] {
  let terms = memo.get(token)
  if (!terms) {
    // shortcut: cleared whole when full, not least-recently-used; a repository with more distinct tokens only re-derives some.
    if (memo.size >= MEMO_TOKENS) memo.clear()
    memo.set(token, terms = tokenTerms(token))
  }
  return terms
}

/** A query's terms: those of its text, and each run of two or three adjacent words joined, as the index holds a multi-word identifier (`lazy relation loader` also asks for `relationloader` and `lazyrelationloader`). */
export function queryTerms(text: string): string[] {
  const words = (text.match(TOKEN) ?? []).flatMap(identifierWords).filter(isWord)
  return [...textTerms(text), ...words.slice(1).map((w, i) => words[i] + w), ...words.slice(2).map((w, i) => words[i]! + words[i + 1] + w)]
}

/**
 * The terms of a file and the lines each occurs on, once per occurrence, ascending: identifiers, comments, docstrings and string
 * literals alike, as they are all words of the text. The path's own segments are terms on line 0.
 */
export function fileTerms(filePath: string, text: string, memo?: Map<string, string[]>): Map<string, number[]> {
  const out = new Map<string, number[]>()
  const add = (t: string, line: number) => { const l = out.get(t); if (l) l.push(line); else out.set(t, [line]) }
  for (const t of textTerms(filePath.replace(/\.[^./]*$/, ''), memo)) add(t, 0)
  text.split('\n').forEach((line, i) => { for (const t of textTerms(line, memo)) add(t, i + 1) })
  return out
}

/**
 * Terms worked out ahead of their rows, by `termsKey`: each file's as its term and lines column, in turn, and its occurrence count. Each is
 * taken, and dropped, when its file's rows are written; flat strings, so holding them costs the heap few objects.
 */
export type ReadyTerms = Map<string, { rows: string[]; n: number }>
const termRows = (terms: Map<string, number[]>) => { const rows: string[] = []; let n = 0; for (const [t, lines] of terms) { rows.push(t, lines.join(' ')); n += lines.length } return { rows, n } }
export const termsKey = (filePath: string, hash: string) => `${filePath}\n${hash}`

/**
 * Works out the terms of files while the host has nothing else to do: while the adapters load the project, before the snapshot's store
 * exists (#624). A slice of about 2 ms at a time, so their replies are read; it stops when `until` settles, or past `maxBytes` of text.
 * shortcut: what a larger repository's files hold past `maxBytes` is worked out at the search-term stage, as before; raise it with a memory budget for it.
 */
export async function precomputeTerms(files: Array<{ path: string; hash: string }>, read: (hash: string) => Buffer | undefined, until: Promise<unknown>, maxBytes = 32 * 1024 * 1024): Promise<ReadyTerms> {
  const ready: ReadyTerms = new Map()
  let settled = false, bytes = 0
  until.then(() => { settled = true }, () => { settled = true })
  const memo = new Map<string, string[]>()
  let slice = performance.now()
  for (const f of files) {
    if (settled || bytes > maxBytes) break
    const content = read(f.hash)
    // A file of more than a megabyte would hold the host for longer than a slice: its terms wait for its rows.
    if (!content || content.length > 1 << 20) continue
    bytes += content.length
    ready.set(termsKey(f.path, f.hash), termRows(fileTerms(f.path, content.toString('utf8'), memo)))
    if (performance.now() - slice >= 2) { await new Promise((resolve) => setImmediate(resolve)); slice = performance.now() }
  }
  return ready
}

/** The rows of one file, unless it has them: its `term_file` row is written with them, last. */
export function fileTermWriter(db: Database.Database, store: EvidenceStore, ready?: ReadyTerms): (f: { id: string; path: string; content_hash: string }) => void {
  const term = db.prepare('insert into term (term, file_id, lines) values (?, ?, ?)')
  const length = db.prepare('insert into term_file (file_id, terms) values (?, ?)')
  const has = db.prepare('select 1 from term_file where file_id = ?').pluck()
  const memo = new Map<string, string[]>()
  return (f) => {
    if (has.get(f.id)) return
    const key = termsKey(f.path, f.content_hash), known = ready?.get(key)
    ready?.delete(key)
    const content = known ? undefined : store.read(f.content_hash)
    if (!known && !content) return
    const { rows, n } = known ?? termRows(fileTerms(f.path, content!.toString('utf8'), memo))
    for (let i = 0; i < rows.length; i += 2) term.run(rows[i], f.id, rows[i + 1])
    length.run(f.id, n)
  }
}

/**
 * Fills `term` and `term_file` from the captured content of each indexed file, at seal time, whatever adapter read it. A whole build
 * writes most files' rows while the adapters analyse (#624): those of a file that did not end indexed go, and only the files left are read.
 */
export function fillTerms(db: Database.Database, store: EvidenceStore, only?: Set<string>, progress?: (done: number, total: number) => void, ready?: ReadyTerms): void {
  const early = db.prepare("select file_id from term_file where file_id not in (select id from file where disposition = 'indexed' and content_hash is not null)").pluck().all() as string[]
  if (early.length) db.prepare('delete from term where file_id in (select value from json_each(?))').run(JSON.stringify(early))
  if (early.length) db.prepare('delete from term_file where file_id in (select value from json_each(?))').run(JSON.stringify(early))
  const files = (db.prepare(`select id, path, content_hash from file where disposition = 'indexed' and content_hash is not null${inOnly(only)} and id not in (select file_id from term_file) order by id`).all(...onlyArgs(only)) as Array<{ id: string; path: string; content_hash: string }>)
  progress?.(0, files.length)
  const write = fileTermWriter(db, store, ready)
  db.transaction(() => {
    for (const [i, f] of files.entries()) {
      if (i > 0 && i % 100 === 0) progress?.(i, files.length)
      write(f)
    }
  })()
  progress?.(files.length, files.length)
}
