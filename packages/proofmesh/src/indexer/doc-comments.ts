// Documentation comments on symbols (FR2340 to FR2348). The comment that documents a declaration is read from the captured text at the span
// its adapter declared, after the last write, as body hashes are (FR130), so every adapter and the syntax tier get the same rules: the
// comment as one more evidence range with its first sentence as a bounded summary, the language's deprecation marker as the `deprecated`
// role, and the code names the comment links to, matched as a Markdown doc's are (FR820), as inferred references.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import type { Raw } from './doc-links.js'
import { inOnly, onlyArgs } from './only.js'

/** Part of snapshot identity: a change to the attachment, summary or marker rules indexes again. */
export const DOC_COMMENTS_VERSION = '2'
/** The longest summary or deprecation message kept, in characters; the evidence range covers the whole comment, whose text stays in the file. */
export const SUMMARY_MAX = 200

type Style = { block?: '/**' | '/*'; line?: RegExp; docstring?: true; attribute: RegExp; links?: true }
const AT = /^\s*@[A-Za-z_]/
const JSDOC: Style = { block: '/**', attribute: AT }
/** Each language's documentation comments and the attribute lines that may stand between one and its declaration (docs/proofmesh/languages.md). */
const STYLES: Record<string, Style> = {
  typescript: JSDOC, javascript: JSDOC, java: JSDOC,
  csharp: { block: '/**', line: /^\/\/\/(?!\/)/, attribute: /^\s*\[\s*[A-Za-z_]/ },
  rust: { block: '/**', line: /^\/\/\/(?!\/)/, attribute: /^\s*#\[/, links: true },
  go: { block: '/*', line: /^\/\//, attribute: /(?!)/, links: true },
  python: { docstring: true, attribute: AT },
}
/** Declarations a comment documents; a module, a project or a framework fact is not one. */
const KINDS = new Set(['function', 'class', 'method', 'interface', 'type_alias', 'variable', 'struct', 'enum', 'property', 'field', 'constructor', 'namespace'])
/** A backticked intra-doc link, `{@link}`, `<see cref>`, a name in backticks, or a bracketed doc link (Go and Rust). */
const REFS = /\[`([^`\n]+)`\](?![([])|\{@link(?:plain)?\s+([^}\s]+)[^}]*\}|<see(?:also)?\s+cref\s*=\s*"([^"]+)"|(?<!`)`([^`\n]+)`(?!`)|\[([A-Za-z_][\w.:]*)\](?![([:])/g

export type DocComment = { doc?: { start: number; end: number; summary?: string; refs: Array<{ text: string; form: 'code' | 'ref'; start: number; end: number }> }; deprecated?: string }

const balance = (s: string) => (s.match(/[([]/g)?.length ?? 0) - (s.match(/[)\]]/g)?.length ?? 0)
const bound = (s: string) => (s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : s)
const decode = (s: string) => Buffer.from(s, 'latin1').toString('utf8')
const inline = (s: string) => s.replace(/\{@\w+\s+([^}\s]+)(?:\s+([^}]*))?\}/g, (_, x: string, label?: string) => label?.trim() || x)
const message = (s: string) => bound(decode(inline(s)).replace(/\s+/g, ' ').trim())

/**
 * The documentation of the declaration at bytes `at` to `end` of `text`, a file decoded as latin1 so an index is a byte offset. Above the
 * declaration: its attribute lines, then a comment that ends on the line just above them (a blank line detaches it, and a licence header at
 * the top of the file is never one); in Python, the docstring that opens its body.
 */
export function docComment(language: string, text: string, at: number, end: number): DocComment | undefined {
  const style = STYLES[language]
  if (!style) return undefined
  const lineStart = (i: number) => text.lastIndexOf('\n', i - 1) + 1
  const lineEnd = (i: number) => { const e = text.indexOf('\n', i); return e < 0 ? text.length : e }
  const ls = lineStart(at)
  // A declaration that is not first on its line, such as a parameter property or a second declarator, documents nothing of its own.
  if (!/^[\s\w$@.]*$/.test(text.slice(ls, at))) return undefined
  // The attribute lines over the declaration, inside its span (C#, Java, TypeScript) or above it (Rust, Python), and its first line.
  let head = ''
  for (let p = ls, depth = 0, n = 0; n < 50 && p < end; n++) {
    const line = text.slice(p, lineEnd(p))
    head += `${line}\n`
    depth += balance(line)
    if (depth <= 0 && !style.attribute.test(line)) break
    p = lineEnd(p) + 1
  }
  let top = ls
  // shortcut: a bracket inside a string of a multi-line attribute miscounts its lines; tokenise attributes if one does.
  for (let cand = ls, depth = 0, pending = ''; cand > 0;) {
    const s = lineStart(cand - 1), line = text.slice(s, cand - 1)
    if (!line.trim()) break
    depth -= balance(line)
    if (depth < 0) break
    pending = `${line}\n${pending}`; cand = s
    if (depth > 0) continue
    if (!style.attribute.test(line)) break
    head = pending + head; pending = ''; top = s
  }
  const found = style.docstring ? docstring(text, at, end) : above(style, text, top, lineStart)
  let doc: DocComment['doc'], lines: string[] = []
  if (found) {
    const raw = text.slice(found.start, found.end)
    lines = found.kind === 'block' ? raw.replace(/^\/\*+/, '').replace(/\*+\/$/, '').split('\n').map((l) => l.replace(/^\s*\*?[ \t]?/, ''))
      : found.kind === 'line' ? raw.split('\n').map((l) => l.trim().replace(style.line!, '').replace(/^ /, ''))
      : raw.replace(/^[rRuU]?("""|'''|"|')/, '').replace(/("""|'''|"|')$/, '').split('\n').map((l) => l.trim())
    if (/copyright|licen[cs]e|spdx/i.test(raw) && !text.slice(0, found.start).replace(/^#![^\n]*\n/, '').trim()) lines = []
    else doc = { start: found.start, end: found.end, ...summaryOf(lines, language === 'csharp'), refs: refsOf(raw, found.start, !!style.links) }
  }
  const deprecated = deprecation(language, head, lines)
  return doc || deprecated !== undefined ? { ...(doc ? { doc } : {}), ...(deprecated !== undefined ? { deprecated } : {}) } : undefined
}

type Found = { start: number; end: number; kind: 'block' | 'line' | 'docstring' }

/** The comment that ends on the line above `top`: a block opened alone on its line, or a run of line comments. */
function above(style: Style, text: string, top: number, lineStart: (i: number) => number): Found | undefined {
  if (top === 0) return undefined
  const s = lineStart(top - 1), line = text.slice(s, top - 1).replace(/\s+$/, ''), t = line.trim()
  if (style.block && t.endsWith('*/')) {
    const close = s + line.lastIndexOf('*/'), open = text.lastIndexOf('/*', close - 1)
    if (open < 0 || text.slice(lineStart(open), open).trim() || !text.startsWith(style.block, open) || text.startsWith('/**/', open)) return undefined
    return { start: open, end: close + 2, kind: 'block' }
  }
  if (!style.line?.test(t)) return undefined
  let first = s
  while (first > 0) { const q = lineStart(first - 1); if (!style.line.test(text.slice(q, first - 1).trim())) break; first = q }
  return { start: first + (/^\s*/.exec(text.slice(first))![0].length), end: s + line.length, kind: 'line' }
}

/** A Python docstring: the string literal that is the first statement after the header's colon. */
function docstring(text: string, at: number, end: number): Found | undefined {
  let i = at
  for (let depth = 0; i < end; i++) {
    const c = text[i]!
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth--
    else if (c === '"' || c === "'") { i = text.indexOf(c, i + 1); if (i < 0) return undefined }
    else if (c === ':' && depth === 0) break
  }
  // A comment runs to the end of its line, so a run of #s or spaces matches one way; `#[^\n]*` alone backtracked 2^n ways (#703).
  const m = /^(?:\s|#[^\n]*(?=\n|$))*([rRuU]?)("""|'''|"|')/.exec(text.slice(i + 1, end))
  if (!m) return undefined
  const start = i + 1 + m[0].length - m[1]!.length - m[2]!.length
  let close = start + m[1]!.length + m[2]!.length
  for (;; close++) {
    close = text.indexOf(m[2]!, close)
    if (close < 0 || close + m[2]!.length > end) return undefined
    if (text[close - 1] !== '\\') break
  }
  return { start, end: close + m[2]!.length, kind: 'docstring' }
}

/** The first sentence of the first paragraph, before any block tag, its inline tags as their text; C#'s from its summary element. */
function summaryOf(lines: string[], xml: boolean): { summary?: string } {
  let text = lines.join('\n')
  if (xml) {
    text = (/<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1] ?? text)
      .replace(/<(?:see|seealso|paramref|typeparamref)\s+\w+\s*=\s*"([^"]*)"\s*\/>/g, (_, x: string) => x.replace(/^[A-Z]:/, '')).replace(/<[^>]+>/g, '')
  }
  const paragraph = inline(text.split(/(?:^|\n)\s*@\w/)[0]!).trim().split(/\n\s*\n/)[0]!.replace(/\s+/g, ' ').trim()
  const sentence = /^.*?[.!?](?=\s|$)/.exec(paragraph)?.[0] ?? paragraph
  return sentence ? { summary: bound(decode(sentence)) } : {}
}

/** The names the comment links to, at their byte offsets in the file; C# member prefixes and generic arguments are dropped. */
function refsOf(raw: string, base: number, links: boolean): NonNullable<DocComment['doc']>['refs'] {
  const out: NonNullable<DocComment['doc']>['refs'] = []
  for (const m of raw.matchAll(REFS)) {
    const i = [1, 2, 3, 4, 5].find((g) => m[g] !== undefined)!
    if (i === 5 && !links) continue
    const written = m[i]!, start = base + m.index + m[0].indexOf(written)
    out.push({ text: decode(written).trim().replace(/^[A-Z]:/, '').replace(/\{[^}]*\}|<[^>]*>/g, ''), form: i === 4 ? 'code' : 'ref', start, end: start + written.length })
  }
  return out
}

/** The deprecation marker: '' when marked with no message, the message (which names the replacement where it does) when it has one. */
function deprecation(language: string, head: string, lines: string[]): string | undefined {
  const text = lines.join('\n')
  if (language === 'go') { const m = /(?:^|\n\s*\n)Deprecated:([\s\S]*?)(?=\n\s*\n|$)/.exec(text); return m ? message(m[1]!) : undefined }
  const tag = /(?:^|\n)\s*@deprecated\b([\s\S]*?)(?=\n\s*@\w|$)/.exec(text)
  const fromDoc = tag && language !== 'csharp' && language !== 'rust' && language !== 'python' ? message(tag[1]!) : undefined
  const marker = language === 'csharp' ? /[[,]\s*(?:System\.)?Obsolete(?:Attribute)?\b\s*(?:\(\s*@?"((?:[^"\\]|\\.)*)")?/.exec(head)
    : language === 'rust' ? /#\[\s*deprecated\b\s*(?:=\s*"((?:[^"\\]|\\.)*)"|\(([^)]*)\))?/.exec(head)
    : language === 'java' ? /@(?:java\.lang\.)?Deprecated\b/.exec(head)
    : language === 'python' ? /@(?:[\w.]+\.)?deprecated\s*(?:\(\s*[rRuU]?(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'))?/.exec(head)
    : null
  if (!marker) return fromDoc
  const said = marker[1] ?? (language === 'rust' && marker[2] ? /note\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(marker[2])?.[1] : marker[2])
  return said ? message(said) : fromDoc ?? ''
}

export type DocRef = Raw & { source: string }

/**
 * Records each documented symbol's comment as evidence and its summary in `detail.doc`, and its deprecation as the `deprecated` role with
 * the message in `detail.deprecated`; answers the names its comment links to, for the caller to match as mentions are matched.
 */
export function fillDocComments(db: Database.Database, store: EvidenceStore, evidence: (path: string, range: { start_byte: number; end_byte: number; start_line: number; end_line: number }) => string, only?: Set<string>, progress?: (done: number, total: number) => void): DocRef[] {
  const files = (db.prepare(`select id, path, language, content_hash from file where disposition = 'indexed' and content_hash is not null${inOnly(only)} order by path`).all(...onlyArgs(only)) as Array<{ id: string; path: string; language: string | null; content_hash: string }>)
  progress?.(0, files.length)
  const symbols = db.prepare('select id, kind, start_byte, end_byte, roles, detail from symbol where file_id = ? order by start_byte, id')
  const set = db.prepare('update symbol set roles = ?, detail = ? where id = ?')
  const refs: DocRef[] = []
  for (const [i, f] of files.entries()) {
    if (i > 0 && i % 100 === 0) progress?.(i, files.length)
    if (!f.language || !STYLES[f.language]) continue
    const rows = (symbols.all(f.id) as Array<{ id: string; kind: string; start_byte: number; end_byte: number; roles: string | null; detail: string | null }>).filter((s) => KINDS.has(s.kind))
    const content = rows.length ? store.read(f.content_hash) : undefined
    if (!content) continue
    const text = content.toString('latin1')
    const starts = [0]
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
    const lineOf = (byte: number) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= byte) lo = mid; else hi = mid - 1 } return lo + 1 }
    for (const s of rows) {
      // A constructor that is no more than its name is the default one the compiler adds: the comment above the class is the class's, not its own.
      if (s.kind === 'constructor' && !text.slice(s.start_byte, s.end_byte).includes('(')) continue
      const d = docComment(f.language, text, s.start_byte, s.end_byte)
      if (!d) continue
      const detail = s.detail ? (JSON.parse(s.detail) as Record<string, unknown>) : {}
      if (d.doc) detail.doc = { evidence_id: evidence(f.path, { start_byte: d.doc.start, end_byte: d.doc.end, start_line: lineOf(d.doc.start), end_line: lineOf(d.doc.end - 1) }), ...(d.doc.summary ? { summary: d.doc.summary } : {}) }
      if (d.deprecated) detail.deprecated = d.deprecated
      const roles = s.roles ? (JSON.parse(s.roles) as string[]) : []
      if (d.deprecated !== undefined && !roles.includes('deprecated')) roles.push('deprecated')
      set.run(roles.length ? JSON.stringify(roles.sort()) : null, Object.keys(detail).length ? JSON.stringify(detail) : null, s.id)
      for (const r of d.doc?.refs ?? []) refs.push({ path: f.path, text: r.text, form: r.form, line: lineOf(r.start), start_byte: r.start, end_byte: r.end, source: s.id })
    }
  }
  progress?.(files.length, files.length)
  return refs
}
