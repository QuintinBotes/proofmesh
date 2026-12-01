// Reads query plans from a PostgreSQL auto_explain log, text or JSON format, or a file of EXPLAIN (FORMAT JSON) documents that carry "Query Text" (#615, FR5500 to FR5503).
// Nothing connects anywhere. Each plan's statement is normalised and fingerprinted as in queries.ts (#583), so a plan joins the query rows by fingerprint. What is kept of a
// plan is, per statement and table: how many plans scanned it sequentially (or through which index), the rows a filter removed, the statement's duration and the column names the
// filter used. The filter text is read for those names and dropped, so no literal is stored.
import fs from 'node:fs'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { STAMP } from './queries.js'
import { fingerprint, normalise, shape } from './sql.js'

export type PlanScan = { fingerprint: string; statement: string; table: string; node: 'seq_scan' | 'index_scan'; index: string; columns: string[]; plans: number; rows_removed: number; duration_ms: number }
export type PlanImport = { source: string; window: { from: string; to: string }; servers: string[]; scans: PlanScan[]; plans: number; skipped: number }

const MAX_FILE = 256 * 1024 * 1024, MAX_STATEMENT = 65536
const bad = (file: string, why: string) => new ProofmeshError('INVALID_ARGUMENT', `Cannot read ${file} as an auto_explain log: ${why}`)
type Node = { node: 'seq_scan' | 'index_scan'; table: string; index: string; filter?: string; removed: number; loops?: number }
type Entry = { query: string; ms: number; nodes: Node[]; at?: number }

const bare = (name: string) => name.replace(/"/g, '').split('.').pop()!.toLowerCase()
const count = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0)

/** The column names a plan filter mentions: casts and literals dropped, aliases and operators ignored. Names only, never the text. */
export function filterColumns(filter: string): string[] {
  const text = normalise(filter).replace(/::[a-z_]+(?:\(\d+(?:,\d+)?\))?(?:\[\])?(?: varying| precision| without time zone| with time zone)?/g, '')
  return shape(`select * from _t where ${text}`).columns.filter((c) => c !== '_t')
}

/** The scans of one JSON plan node and its children. A Bitmap Index Scan has no relation of its own: the Bitmap Heap Scan above it names it. */
function walk(plan: Record<string, unknown>, rel: string | undefined, out: Node[]): void {
  const type = String(plan['Node Type'] ?? ''), table = typeof plan['Relation Name'] === 'string' ? bare(plan['Relation Name']) : rel
  const loops = Math.max(1, count(plan['Actual Loops']))
  if (type === 'Seq Scan' && table) out.push({ node: 'seq_scan', table, index: '', ...(typeof plan.Filter === 'string' ? { filter: plan.Filter } : {}), removed: count(plan['Rows Removed by Filter']) * loops })
  else if (/^Index(?: Only)? Scan$|^Bitmap Index Scan$/.test(type) && table && typeof plan['Index Name'] === 'string') out.push({ node: 'index_scan', table, index: plan['Index Name'].toLowerCase(), removed: 0 })
  for (const child of Array.isArray(plan.Plans) ? plan.Plans : []) if (child && typeof child === 'object') walk(child as Record<string, unknown>, type === 'Bitmap Heap Scan' ? table : undefined, out)
}

function jsonEntry(doc: unknown, ms: number, at?: number): Entry | undefined {
  const d = doc as { 'Query Text'?: unknown; Plan?: unknown; 'Execution Time'?: unknown } | null
  if (typeof d?.['Query Text'] !== 'string' || !d.Plan || typeof d.Plan !== 'object') return undefined
  const nodes: Node[] = []
  walk(d.Plan as Record<string, unknown>, undefined, nodes)
  return { query: d['Query Text'], ms: ms || Number(d['Execution Time']) || 0, nodes, ...(at === undefined ? {} : { at }) }
}

const NODE = /^(\s*)(?:->\s*)?(Parallel Seq Scan|Seq Scan|Index Only Scan|Index Scan|Bitmap Heap Scan|Bitmap Index Scan)(?: Backward)?(?: using (\S+))?(?: on (\S+))?[^()]*\(cost=/
const ANY_NODE = /^\s*(?:->\s*)?[A-Z][\w ]*?(?: .*?)?\s+\(cost=/

/** A text-format plan: the statement after `Query Text:` up to the first plan node, then each scan node with the Filter and Rows Removed by Filter lines under it. */
function textEntry(body: string[], ms: number, at?: number): Entry | undefined {
  const first = body.findIndex((l) => ANY_NODE.test(l))
  const head = body.findIndex((l) => /^\s*Query Text: /.test(l))
  if (head < 0 || first < 0) return undefined
  const query = [body[head]!.replace(/^\s*Query Text: /, ''), ...body.slice(head + 1, first)].join('\n')
  const nodes: Node[] = [], heaps: Array<{ indent: number; table: string }> = []
  let last: Node | undefined
  for (const line of body.slice(first)) {
    const m = NODE.exec(line)
    if (m) {
      const indent = m[1]!.length, type = m[2]!, loops = Math.max(1, count(/loops=(\d+)/.exec(line)?.[1]))
      while (heaps.length && heaps.at(-1)!.indent >= indent) heaps.pop()
      last = undefined
      if (type === 'Bitmap Heap Scan' && m[4]) heaps.push({ indent, table: bare(m[4]) })
      else if (type.endsWith('Seq Scan') && m[4]) nodes.push(last = { node: 'seq_scan', table: bare(m[4]), index: '', removed: 0, loops })
      else if (type === 'Bitmap Index Scan' && heaps.at(-1) && m[4]) nodes.push({ node: 'index_scan', table: heaps.at(-1)!.table, index: m[4].toLowerCase(), removed: 0 })
      else if (m[3] && m[4]) nodes.push({ node: 'index_scan', table: bare(m[4]), index: m[3].toLowerCase(), removed: 0 })
    } else if (ANY_NODE.test(line)) last = undefined
    else if (last && /^\s*Filter: /.test(line)) last.filter = line.replace(/^\s*Filter: /, '')
    else if (last && /^\s*Rows Removed by Filter: /.test(line)) last.removed = count(line.replace(/^\D*/, '')) * (last.loops ?? 1)
  }
  return { query, ms, nodes, ...(at === undefined ? {} : { at }) }
}

const HEADER = /(?:LOG|DEBUG\d?|INFO|NOTICE):\s+duration: ([\d.]+) ms\s+plan:\s*(.*)$/

function entriesOf(file: string, text: string): { entries: Entry[]; skipped: number; whole: boolean } {
  let skipped = 0
  const entries: Entry[] = []
  if (/^\s*[[{]/.test(text)) {
    const doc = JSON.parse(text)
    for (const d of Array.isArray(doc) ? doc : [doc]) { const e = jsonEntry(d, 0); if (e) entries.push(e); else skipped++ }
    return { entries, skipped, whole: true }
  }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER.exec(lines[i]!)
    if (!m) continue
    const at = Date.parse((STAMP.exec(lines[i]!)?.[1] ?? '').replace(' UTC', 'Z'))
    const body = m[2] ? [m[2]] : []
    while (i + 1 < lines.length && /^\s/.test(lines[i + 1]!)) body.push(lines[++i]!)
    const ms = Number(m[1]), when = Number.isNaN(at) ? undefined : at
    let e: Entry | undefined
    try { e = /^\s*\{/.test(body.join('\n')) ? jsonEntry(JSON.parse(body.join('\n')), ms, when) : textEntry(body, ms, when) } catch { e = undefined }
    if (e) entries.push(e)
    else skipped++
  }
  if (!entries.length && !skipped) throw bad(file, 'no "duration: N ms  plan:" entries and no EXPLAIN JSON')
  return { entries, skipped, whole: false }
}

export function readPlans(file: string, o: { source?: string; from?: string; to?: string; server?: string } = {}): PlanImport {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
  if (fs.statSync(file).size > MAX_FILE) throw bad(file, `larger than ${MAX_FILE / 1024 / 1024} MiB`)
  let read: ReturnType<typeof entriesOf>
  try { read = entriesOf(file, fs.readFileSync(file, 'utf8')) } catch (e) { throw e instanceof ProofmeshError ? e : bad(file, (e as Error).message) }
  let skipped = read.skipped
  const groups = new Map<string, PlanScan & { cols: Set<string> }>()
  for (const e of read.entries) {
    if (e.query.length > MAX_STATEMENT) { skipped++; continue }
    const statement = normalise(e.query), fp = fingerprint(statement)
    for (const n of new Map(e.nodes.map((x) => [JSON.stringify([x.table, x.node, x.index]), x])).values()) {
      const k = JSON.stringify([fp, n.table, n.node, n.index]), g = groups.get(k) ?? { fingerprint: fp, statement, table: n.table, node: n.node, index: n.index, columns: [], plans: 0, rows_removed: 0, duration_ms: 0, cols: new Set<string>() }
      g.plans++; g.duration_ms += e.ms
      // A statement can scan one table twice (a self join): its filters and removed rows add up.
      for (const same of e.nodes.filter((x) => x.table === n.table && x.node === n.node && x.index === n.index)) { g.rows_removed += same.removed; if (same.filter) for (const c of filterColumns(same.filter)) g.cols.add(c) }
      groups.set(k, g)
    }
  }
  const times = read.entries.flatMap((e) => (e.at === undefined ? [] : [e.at])), mtime = fs.statSync(file).mtime.toISOString()
  const window = { from: o.from ?? (times.length ? new Date(Math.min(...times)).toISOString() : mtime), to: o.to ?? (times.length ? new Date(Math.max(...times)).toISOString() : mtime) }
  if (Number.isNaN(Date.parse(window.from)) || Number.isNaN(Date.parse(window.to))) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window must be RFC 3339 date-times`)
  if (Date.parse(window.from) > Date.parse(window.to)) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window starts after it ends`)
  return {
    source: o.source ?? path.basename(file).replace(/\.[^.]*$/, ''), window, servers: o.server ? [o.server] : [], plans: read.entries.length, skipped,
    scans: [...groups.values()].map(({ cols, ...g }) => ({ ...g, columns: [...cols].sort() })).sort((a, b) => (a.fingerprint + a.table + a.node + a.index < b.fingerprint + b.table + b.node + b.index ? -1 : 1)),
  }
}
