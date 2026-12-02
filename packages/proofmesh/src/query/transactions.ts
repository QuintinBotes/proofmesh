// Transaction boundaries (#616, FR5400 to FR5409): the functions that open a transaction, and the HTTP, message and service calls made inside one.
// An opener is read from source by pattern (an ORM unit of work, a transaction callback, a begin and its commit, an explicit BEGIN, a decorator or an
// attribute), so every row is `inferred`. The calls are the snapshot's outbound facts (`dispatches_to` an endpoint, `publishes`, `sends_to`,
// `calls_service`): those whose site lies in the transaction's scope, and those a resolved call made in that scope reaches, through interfaces too.
import { closedSql, meets, nonVirtualSql, reachedClosed } from '../meshstore/closed.js'
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { balanced } from './column-sites.js'

export type Opener = { api: string; kind: 'unit_of_work' | 'transaction'; line: number; scope: { from_line: number; to_line: number } }
export type ExternalCall = { kind: 'http' | 'message' | 'service'; target: string; path: string; line: number; call_line: number; via: string[]; opener: Opener }
export type Boundary = { symbol_id: string; kind: string; name: string; qualified_name: string; path: string; line: number; opens: Opener[]; calls: ExternalCall[] }

type Scope = 'function' | 'args' | 'pyblock' | { until: RegExp }
type Match = { at: number; api: string; kind: Opener['kind']; scope: Scope }
type Fn = { id: string; kind: string; name: string; qualified_name: string; start_byte: number; end_byte: number; start_line: number }

const SQL = /['"`]\s*(?:BEGIN(?:\s+TRANSACTION)?|START\s+TRANSACTION)\s*;?\s*['"`]/gi
const SQL_END = /['"`]\s*(?:COMMIT|ROLLBACK)\b/i
const ATTRIBUTE = /\[\s*(?:[\w.]+\.)?(?:Transactional|Transaction|UnitOfWork)(?:Attribute)?\b/g
const FILES = /\.(?:[cm]?[jt]sx?|cs|py)$/
// Files with none of these are not read further.
const QUICK = /transaction|SaveChanges|UnitOfWork|\bBEGIN\b|atomic|\.begin(?:_nested)?\s*\(/i

const all = (text: string, re: RegExp, api: (m: RegExpMatchArray) => string, kind: Opener['kind'], scope: Scope, at: (m: RegExpMatchArray) => number = (m) => m.index!, keep: (m: RegExpMatchArray) => boolean = () => true): Match[] =>
  [...text.matchAll(re)].filter(keep).map((m) => ({ at: at(m), api: api(m), kind, scope }))

/** A comment-only line, blanked to spaces of the same length so every offset stays. Shortcut: a trailing or block comment's text is still scanned. */
const unComment = (text: string, py: boolean) => text.replace(py ? /^[ \t]*#.*$/gm : /^[ \t]*(?:\/\/|\/\*|\*).*$/gm, (c) => ' '.repeat(c.length))

function openers(text: string, path: string): Match[] {
  const sql = all(text, SQL, () => 'BEGIN', 'transaction', { until: SQL_END })
  if (path.endsWith('.py')) {
    const out = sql
    for (const m of text.matchAll(/^([ \t]*)(async\s+with\s+|with\s+)?[^\n]*?\.(begin_nested|begin|atomic)\s*\(/gm)) {
      if (!/^[ \t]*(?:async\s+)?def\b/.test(m[0])) out.push({ at: m.index!, api: `${m[3]}()`, kind: 'transaction', scope: m[2] ? 'pyblock' : { until: /\.(?:commit|rollback)\s*\(/ } })
    }
    return [...out, ...all(text, /^[ \t]*@(?:[\w.]+\.)?(?:transactional|atomic)\b/gm, (m) => m[0].trim(), 'transaction', 'function', (m) => m.index! + m[0].search(/@/))]
  }
  if (path.endsWith('.cs')) {
    // A call, not the declaration of a method of that name: a declaration follows its return type.
    const call = (m: RegExpMatchArray) => { const before = text.slice(Math.max(0, m.index! - 40), m.index).trimEnd(); return !/[\w>\]]$/.test(before) || /(?:=>|\bawait|\breturn|\belse)$/.test(before) }
    return [
      ...sql,
      ...all(text, /\bBeginTransaction(?:Async)?\s*\(/g, () => 'BeginTransaction', 'transaction', { until: /\.\s*(?:Commit|Rollback)(?:Async)?\s*\(/ }, undefined, call),
      ...all(text, /\bnew\s+TransactionScope\s*\(/g, () => 'TransactionScope', 'transaction', { until: /\.\s*Complete\s*\(/ }),
      ...all(text, ATTRIBUTE, (m) => `${m[0]}]`, 'transaction', 'function'),
      ...all(text, /\bSaveChanges(?:Async)?\s*\(/g, (m) => m[0].replace(/\s*\($/, ''), 'unit_of_work', 'args', (m) => m.index! + m[0].length - 1, call),
    ]
  }
  return [
    ...sql,
    ...all(text, /\.\s*(\$?transaction)\s*\(/g, (m) => `${m[1]}()`, 'transaction', 'args', (m) => m.index! + m[0].length - 1),
    ...all(text, /\.\s*startTransaction\s*\(/g, () => 'startTransaction()', 'transaction', { until: /\.\s*(?:commitTransaction|rollbackTransaction)\s*\(/ }),
    ...all(text, /\.\s*beginTransaction\s*\(/g, () => 'beginTransaction()', 'transaction', { until: /\.\s*(?:commit|rollback)\s*\(/ }),
    ...all(text, /@(?:Transactional|Transaction)\b/g, (m) => m[0], 'transaction', 'function'),
  ]
}

/** The end of an indented block that starts on the line holding `at`: the last following line indented deeper than that line. */
function pyBlockEnd(text: string, at: number): number {
  const start = text.lastIndexOf('\n', at) + 1, indent = /^[ \t]*/.exec(text.slice(start))![0].length
  let end = text.indexOf('\n', start), pos = end
  while (pos >= 0 && pos < text.length) {
    const next = text.indexOf('\n', pos + 1), line = text.slice(pos + 1, next < 0 ? text.length : next)
    if (line.trim() && /^[ \t]*/.exec(line)![0].length <= indent) break
    if (line.trim()) end = next < 0 ? text.length : next
    pos = next
  }
  return end < 0 ? text.length : end
}

const strip = ({ from: _f, to: _t, ...x }: Opener & { from: number; to: number }): Opener => x
const KIND = { dispatches_to: 'http', publishes: 'message', sends_to: 'message', calls_service: 'service' } as const
const OUTBOUND = "a.resolution = 'resolved' and ((a.type = 'dispatches_to' and t.kind = 'endpoint' and json_extract(a.detail, '$.direction') = 'outbound') or (a.type = 'publishes' and t.kind = 'channel') or a.type = 'sends_to' or (a.type = 'calls_service' and t.kind = 'service'))"

/** Every function that opens a transaction in the snapshot, with the external calls made inside it. Nothing is read from a file that names no transaction. */
export function transactionBoundaries(db: Database.Database, store: EvidenceStore, o: { maxDepth: number }): Boundary[] {
  const files = (db.prepare("select id, path, content_hash as hash from file where disposition = 'indexed' and content_hash is not null order by path").all() as Array<{ id: string; path: string; hash: string }>).filter((f) => FILES.test(f.path) && !f.path.endsWith('.d.ts'))
  const fnsOf = db.prepare("select id, kind, name, qualified_name, start_byte, end_byte, start_line from symbol where file_id = ? and kind in ('function', 'method') order by start_byte")
  const facts = db.prepare(`select a.type, a.site_path, a.site_byte, t.qualified_name as target from assertion a join symbol t on t.id = a.target_id where a.source_id = ? and ${OUTBOUND}`)
  const calls = db.prepare(`select a.target_id as id, a.site_byte, ${closedSql()} as closed, ${nonVirtualSql()} as non_virtual from assertion a where a.source_id = ? and a.type = 'calls' and a.resolution = 'resolved' and a.target_id is not null`)
  const impls = db.prepare(`select e.src, ${closedSql()} as closed from edge e join assertion a on a.id = e.assertion_id where e.dst = ? and e.type in ('implements', 'overrides') and e.resolution = 'resolved'`)
  const named = db.prepare('select s.qualified_name, f.path from symbol s join file f on f.id = s.file_id where s.id = ?')
  const byPath = db.prepare("select content_hash as hash from file where path = ? and disposition = 'indexed'")
  const texts = new Map<string, string | null>()
  const textOf = (hash: string | undefined) => {
    if (!hash) return null
    if (!texts.has(hash)) texts.set(hash, store.read(hash)?.toString('latin1') ?? null)
    return texts.get(hash)!
  }
  /** The 1-based line of a byte offset: the text is read as latin1, so a character is a byte. */
  const lineIn = (path: string, byte: number, own?: string) => {
    const t = own ?? textOf((byPath.get(path) as { hash: string } | undefined)?.hash)
    if (t === null || t === undefined) return 0
    let n = 1
    for (let i = t.indexOf('\n'); i >= 0 && i < byte; i = t.indexOf('\n', i + 1)) n++
    return n
  }
  const out: Boundary[] = []
  for (const f of files) {
    const raw = textOf(f.hash)
    if (!raw || !QUICK.test(raw)) continue
    const text = unComment(raw, f.path.endsWith('.py')), fns = fnsOf.all(f.id) as Fn[]
    const innermost = (at: number) => fns.filter((x) => x.start_byte <= at && at < x.end_byte).sort((a, b) => a.end_byte - a.start_byte - (b.end_byte - b.start_byte))[0]
    const found = new Map<string, { fn: Fn; opens: Array<Opener & { from: number; to: number }> }>()
    for (const m of openers(text, f.path)) {
      // A Python decorator sits before its function's span: it belongs to the next function when nothing but decorators lies between.
      const fn = innermost(m.at) ?? (m.scope === 'function' ? fns.find((x) => x.start_byte >= m.at && !/\b(?:def|class)\b/.test(text.slice(m.at, x.start_byte))) : undefined)
      if (!fn) continue
      const to = m.scope === 'function' ? fn.end_byte : m.scope === 'args' ? m.at + balanced(text, m.at).length : m.scope === 'pyblock' ? pyBlockEnd(text, m.at)
        : Math.min(fn.end_byte, (() => { const rest = text.slice(m.at, fn.end_byte), hit = m.scope.until.exec(rest); return hit ? m.at + hit.index : fn.end_byte })())
      const from = m.scope === 'function' ? fn.start_byte : m.at
      const row = found.get(fn.id) ?? found.set(fn.id, { fn, opens: [] }).get(fn.id)!
      row.opens.push({ api: m.api, kind: m.kind, line: lineIn(f.path, m.at, raw), scope: { from_line: lineIn(f.path, from, raw), to_line: lineIn(f.path, to, raw) }, from, to })
    }
    for (const { fn, opens } of found.values()) {
      // A save that an explicit transaction of the same function already holds is that transaction's, not a unit of work of its own.
      const kept = opens.filter((x) => x.kind !== 'unit_of_work' || !opens.some((y) => y.kind === 'transaction' && y.from <= x.from && x.from < y.to)).sort((a, b) => a.from - b.from)
      const sources = fns.filter((x) => x.id === fn.id || (x.start_byte >= fn.start_byte && x.end_byte <= fn.end_byte)).map((x) => x.id), seen = new Set<string>(), result: ExternalCall[] = []
      for (const open of kept) {
        const add = (c: Omit<ExternalCall, 'opener'>) => {
          const key = `${c.kind}\0${c.target}\0${c.path}\0${c.line}\0${c.call_line}\0${open.line}`
          if (!seen.has(key)) { seen.add(key); result.push({ ...c, opener: strip(open) }) }
        }
        // Direct: a fact made in this function, or in a nested one, at a site in scope.
        const queue: Array<{ id: string; closed: string | null; via: string[]; call_line: number }> = []
        for (const s of sources) {
          for (const x of facts.all(s) as Array<{ type: keyof typeof KIND; site_path: string; site_byte: number; target: string }>) {
            if (x.site_path === f.path && x.site_byte >= open.from && x.site_byte < open.to) { const line = lineIn(f.path, x.site_byte, raw); add({ kind: KIND[x.type], target: x.target, path: x.site_path, line, call_line: line, via: [] }) }
          }
          for (const c of calls.all(s) as Array<{ id: string; site_byte: number; closed: string | null; non_virtual: string | null }>) {
            if (c.site_byte >= open.from && c.site_byte < open.to) queue.push({ id: c.id, closed: reachedClosed(c.closed, c.non_virtual) ?? null, via: [], call_line: lineIn(f.path, c.site_byte, raw) })
          }
        }
        // Transitive: what those callees (and the implementations of an interface member) make, to max_depth hops.
        const visited = new Set<string>(sources)
        for (let depth = 0; queue.length && depth < o.maxDepth; depth++) {
          const next: typeof queue = []
          for (const q of queue.splice(0)) {
            for (const id of [q.id, ...(impls.all(q.id) as Array<{ src: string; closed: string | null }>).filter((r) => meets(q.closed, r.closed)).map((r) => r.src)]) {
              if (visited.has(id)) continue
              visited.add(id)
              const via = [...q.via, (named.get(id) as { qualified_name: string } | undefined)?.qualified_name ?? id]
              for (const x of facts.all(id) as Array<{ type: keyof typeof KIND; site_path: string; site_byte: number; target: string }>) add({ kind: KIND[x.type], target: x.target, path: x.site_path, line: lineIn(x.site_path, x.site_byte), call_line: q.call_line, via })
              for (const c of calls.all(id) as Array<{ id: string; closed: string | null; non_virtual: string | null }>) next.push({ id: c.id, closed: reachedClosed(c.closed, c.non_virtual) ?? null, via, call_line: q.call_line })
            }
          }
          queue.push(...next)
        }
      }
      out.push({ symbol_id: fn.id, kind: fn.kind, name: fn.name, qualified_name: fn.qualified_name, path: f.path, line: kept[0]?.line ?? fn.start_line, opens: kept.map(strip), calls: result })
    }
  }
  return out
}

const what = (c: ExternalCall) => (c.kind === 'http' ? 'an HTTP call' : c.kind === 'message' ? 'a message' : 'a service call')

/** The findings get_findings lists, shaped like an imported one: one per function that opens a transaction, and one per external call inside one. */
export function transactionFindings(boundaries: Boundary[]) {
  const base = (b: Boundary) => ({
    import: 'proofmesh', tool: 'proofmesh transactions', end_line: null, rank: null, precision: null, stale: null, evidence: 'inferred' as const,
    symbol: { id: b.symbol_id, kind: b.kind, name: b.name, qualified_name: b.qualified_name },
  })
  return boundaries.flatMap((b) => [
    { ...base(b), rule: 'transaction_boundary', level: 'note', message: `${b.qualified_name} opens a transaction: ${b.opens.map((x) => `${x.api} (line ${x.line})`).join(', ')}.`, path: b.path, line: b.line as number | null, transaction: { opens: b.opens } },
    ...b.calls.map((c) => ({
      ...base(b), rule: 'external_call_in_transaction', level: 'warning',
      message: `${b.qualified_name} makes ${what(c)} to ${c.target} inside a transaction opened by ${c.opener.api} (line ${c.opener.line})${c.via.length ? `, through ${c.via.join(' -> ')}` : ''}: ${c.path}:${c.line}.`,
      path: b.path, line: c.call_line as number | null, transaction: { opens: [c.opener], call: { kind: c.kind, target: c.target, path: c.path, line: c.line, via: c.via } },
    })),
  ])
}
