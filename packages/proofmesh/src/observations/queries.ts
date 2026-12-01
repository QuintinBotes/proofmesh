// Reads database query observations from a file a person provides (#583, FR2190 to FR2192): OTLP JSON spans with a db statement, a pg_stat_statements
// export (JSON rows or CSV) and a Postgres slow-query log. Nothing connects anywhere. The file is untrusted: each reader checks its structure, and the
// result is checked against schemas/observations/queries.0.1.schema.json before it is stored.
import fs from 'node:fs'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { check } from '../core/schemas.js'
import { spanName, type Span } from './otlp.js'
import { fingerprint, normalise, shape } from './sql.js'

export const QUERY_FORMATS = ['otlp-json', 'pg-stat-statements', 'slow-log'] as const
export type QueryFormat = (typeof QUERY_FORMATS)[number]
export type QueryRow = {
  fingerprint: string; statement: string; op: string; tables: string[]; columns: string[]; selected: string[] | null
  calls: number; total_ms: number; mean_ms: number; min_ms: number | null; max_ms: number; p50_ms: number | null; p95_ms: number | null; p99_ms: number | null
  site: string | null; site_evidence?: 'span' | 'parent_span'
}
export type QueryImport = { format: QueryFormat; source: string; window: { from: string; to: string }; queries: QueryRow[]; skipped: number }

const MAX_FILE = 256 * 1024 * 1024, MAX_STATEMENT = 65536
const bad = (file: string, format: string, why: string) => new ProofmeshError('INVALID_ARGUMENT', `Cannot read ${file} as ${format}: ${why}`)

/** Rows of one statement and site, built from every duration seen (OTLP spans, slow-log entries): nearest-rank percentiles. */
function timed(statement: string, site: string | null, evidence: QueryRow['site_evidence'], ms: number[]): QueryRow {
  const sorted = [...ms].sort((a, b) => a - b), total = sorted.reduce((a, b) => a + b, 0)
  const at = (p: number) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!
  const n = normalise(statement)
  return { fingerprint: fingerprint(n), statement: n, ...shape(n), calls: sorted.length, total_ms: total, mean_ms: total / sorted.length, min_ms: sorted[0]!, max_ms: sorted.at(-1)!, p50_ms: at(50), p95_ms: at(95), p99_ms: at(99), site, ...(evidence ? { site_evidence: evidence } : {}) }
}

function otlp(file: string, spanLimit = 5_000_000): Omit<QueryImport, 'format' | 'source'> {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(doc?.resourceSpans)) throw bad(file, 'OTLP JSON', 'no resourceSpans array')
  const spans = new Map<string, { span: Span; start: bigint; end: bigint }>()
  const nano = (v: unknown) => {
    if ((typeof v !== 'string' && !Number.isSafeInteger(v)) || !/^\d+$/.test(String(v))) throw bad(file, 'OTLP JSON', 'invalid span timestamp')
    return BigInt(String(v))
  }
  for (const resource of doc.resourceSpans)
    for (const scope of resource?.scopeSpans ?? [])
      for (const span of (scope?.spans ?? []) as Span[]) {
        if (typeof span?.traceId !== 'string' || typeof span.spanId !== 'string') throw bad(file, 'OTLP JSON', 'a span is missing its traceId or spanId')
        if (spans.size >= spanLimit) throw bad(file, 'OTLP JSON', `more than ${spanLimit} spans`)
        const start = nano(span.startTimeUnixNano), end = nano(span.endTimeUnixNano)
        if (end < start) throw bad(file, 'OTLP JSON', 'span ends before its start')
        spans.set(span.traceId.toLowerCase() + ':' + span.spanId.toLowerCase(), { span, start, end })
      }
  if (!spans.size) throw bad(file, 'OTLP JSON', 'no spans')
  const text = (s: Span, ...keys: string[]) => keys.map((k) => s.attributes?.find((a) => a.key === k)?.value?.stringValue).find((v) => typeof v === 'string' && v)
  const groups = new Map<string, { statement: string; site: string | null; evidence?: 'span' | 'parent_span'; ms: number[] }>()
  let skipped = 0, from: bigint | undefined, to: bigint | undefined
  for (const { span, start, end } of spans.values()) {
    from = from === undefined || start < from ? start : from
    to = to === undefined || end > to ? end : to
    const statement = text(span, 'db.statement', 'db.query.text')
    if (!statement) continue
    if (statement.length > MAX_STATEMENT) { skipped++; continue }
    // The span's own code attributes, else those of the nearest named ancestor: instrumentation names the driver call, the application names its caller.
    let site = spanName(span), evidence: 'span' | 'parent_span' | undefined = site ? 'span' : undefined
    for (let p = span, i = 0; !site && p.parentSpanId && i < 8; i++) {
      const parent = spans.get(p.traceId.toLowerCase() + ':' + p.parentSpanId.toLowerCase())?.span
      if (!parent) break
      site = spanName(parent)
      evidence = site ? 'parent_span' : undefined
      p = parent
    }
    const key = JSON.stringify([normalise(statement), site ?? null])
    const g = groups.get(key) ?? { statement, site: site ?? null, evidence, ms: [] }
    g.ms.push(Number(end - start) / 1e6)
    groups.set(key, g)
  }
  const iso = (ns: bigint) => new Date(Number(ns / 1000000n)).toISOString()
  return { window: { from: iso(from!), to: iso((to! + 999999n) / 1000000n * 1000000n) }, skipped, queries: [...groups.values()].map((g) => timed(g.statement, g.site, g.evidence, g.ms)) }
}

/** Fields of CSV text: quoted fields may hold commas, quotes (doubled) and line breaks. */
function csv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], field = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ } else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.some((f) => f !== '')) rows.push(row)
      row = []
    } else field += c
  }
  row.push(field)
  if (row.some((f) => f !== '')) rows.push(row)
  return rows
}

function pgStat(file: string): Omit<QueryImport, 'format' | 'source'> {
  const text = fs.readFileSync(file, 'utf8')
  let rows: Array<Record<string, unknown>>
  if (/^\s*[[{]/.test(text)) {
    const doc = JSON.parse(text)
    rows = Array.isArray(doc) ? doc : doc?.rows
  } else {
    const [head, ...body] = csv(text)
    rows = body.map((r) => Object.fromEntries(head!.map((h, i) => [h.trim(), r[i]])))
  }
  if (!Array.isArray(rows)) throw bad(file, 'a pg_stat_statements export', 'expected a JSON array of rows, an object with rows, or CSV with a header')
  const num = (r: Record<string, unknown>, ...keys: string[]) => {
    const v = keys.map((k) => r[k]).find((x) => x !== undefined && x !== null && x !== '')
    if (v === undefined) return undefined
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0) throw bad(file, 'a pg_stat_statements export', `${keys[0]} is not a non-negative number`)
    return n
  }
  const merged = new Map<string, QueryRow>()
  let skipped = 0
  for (const r of rows) {
    if (typeof r !== 'object' || r === null || typeof r.query !== 'string') throw bad(file, 'a pg_stat_statements export', 'a row has no query text')
    const calls = num(r, 'calls'), total = num(r, 'total_exec_time', 'total_time')
    if (calls === undefined || total === undefined || !Number.isInteger(calls)) throw bad(file, 'a pg_stat_statements export', 'a row needs integer calls and total_exec_time (or total_time)')
    if (calls === 0 || r.query.length > MAX_STATEMENT || r.query.startsWith('<insufficient privilege>')) { skipped++; continue }
    const n = normalise(r.query), min = num(r, 'min_exec_time', 'min_time') ?? null, max = num(r, 'max_exec_time', 'max_time') ?? total / calls
    const had = merged.get(fingerprint(n))
    if (had) {
      had.calls += calls; had.total_ms += total; had.mean_ms = had.total_ms / had.calls
      had.min_ms = had.min_ms === null || min === null ? null : Math.min(had.min_ms, min); had.max_ms = Math.max(had.max_ms, max)
    } else merged.set(fingerprint(n), { fingerprint: fingerprint(n), statement: n, ...shape(n), calls, total_ms: total, mean_ms: total / calls, min_ms: min, max_ms: max, p50_ms: null, p95_ms: null, p99_ms: null, site: null })
  }
  const mtime = fs.statSync(file).mtime.toISOString()
  return { window: { from: mtime, to: mtime }, skipped, queries: [...merged.values()] }
}

const STAMP = /^(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?: ?(?:Z|UTC|[+-]\d\d(?::?\d\d)?))?)/
const ENTRY = /(?:LOG|DEBUG\d?|INFO|NOTICE):\s+duration: ([\d.]+) ms\s+(?:statement|(?:execute|parse|bind) [^:]*):\s?(.*)$/

function slowLog(file: string): Omit<QueryImport, 'format' | 'source'> {
  const entries: Array<{ ms: number; sql: string; at?: number }> = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^\s/.test(line) && entries.length) { entries.at(-1)!.sql += '\n' + line; continue }
    const m = ENTRY.exec(line)
    if (!m) continue
    const at = Date.parse((STAMP.exec(line)?.[1] ?? '').replace(' UTC', 'Z'))
    entries.push({ ms: Number(m[1]), sql: m[2]!, ...(Number.isNaN(at) ? {} : { at }) })
  }
  if (!entries.length) throw bad(file, 'a Postgres slow-query log', 'no "duration: N ms statement: ..." entries')
  const groups = new Map<string, { sql: string; ms: number[] }>()
  let skipped = 0
  for (const e of entries) {
    if (e.sql.length > MAX_STATEMENT || !Number.isFinite(e.ms)) { skipped++; continue }
    const k = normalise(e.sql), g = groups.get(k) ?? { sql: e.sql, ms: [] }
    g.ms.push(e.ms); groups.set(k, g)
  }
  const times = entries.flatMap((e) => (e.at === undefined ? [] : [e.at]))
  const mtime = fs.statSync(file).mtime.toISOString()
  const window = times.length ? { from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString() } : { from: mtime, to: mtime }
  return { window, skipped, queries: [...groups.values()].map((g) => timed(g.sql, null, undefined, g.ms)) }
}

/** Reads and validates a query file. A window the person gives replaces the one the file implies. */
export function readQueries(file: string, format: QueryFormat, o: { source?: string; from?: string; to?: string } = {}): QueryImport {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
  if (fs.statSync(file).size > MAX_FILE) throw bad(file, format, `larger than ${MAX_FILE / 1024 / 1024} MiB`)
  let read: Omit<QueryImport, 'format' | 'source'>
  try {
    read = { 'otlp-json': otlp, 'pg-stat-statements': pgStat, 'slow-log': slowLog }[format](file)
  } catch (e) {
    throw e instanceof ProofmeshError ? e : bad(file, format, (e as Error).message)
  }
  const window = { from: o.from ?? read.window.from, to: o.to ?? read.window.to }
  const imported: QueryImport = { format, source: o.source ?? path.basename(file).replace(/\.[^.]*$/, ''), ...read, window }
  if (Number.isNaN(Date.parse(window.from)) || Number.isNaN(Date.parse(window.to))) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window must be RFC 3339 date-times`)
  if (Date.parse(window.from) > Date.parse(window.to)) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window starts after it ends`)
  const { skipped, ...stored } = imported
  const problem = check('observations/queries.0.1.schema.json', stored)
  if (problem) throw bad(file, format, problem)
  return imported
}
