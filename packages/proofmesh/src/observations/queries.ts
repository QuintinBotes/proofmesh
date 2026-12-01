// Reads database query observations from a file a person provides (#583, FR2190 to FR2192; #608, FR2205 to FR2209): OTLP JSON spans with a db statement or
// summary, a pg_stat_statements or MySQL digest export (JSON rows or CSV) and a Postgres slow-query log. Nothing connects anywhere. The file is untrusted: each reader checks its structure, and the
// result is checked against schemas/observations/queries.0.1.schema.json before it is stored.
import fs from 'node:fs'
import path from 'node:path'
import { ProofmeshError } from '../core/errors.js'
import { check } from '../core/schemas.js'
import { spanName, type Span } from './otlp.js'
import { commentSite, fingerprint, normalise, shape, sqlcommenter, truncated } from './sql.js'

export const QUERY_FORMATS = ['otlp-json', 'pg-stat-statements', 'mysql-digest', 'slow-log'] as const
export type QueryFormat = (typeof QUERY_FORMATS)[number]
export type QueryRow = {
  fingerprint: string; statement: string; op: string; tables: string[]; columns: string[]; selected: string[] | null
  calls: number; total_ms: number; mean_ms: number; min_ms: number | null; max_ms: number; p50_ms: number | null; p95_ms: number | null; p99_ms: number | null
  site: string | null; site_evidence?: 'span' | 'parent_span' | 'comment'
  /** Runs of REPEAT_MIN or more sequential spans of this statement under one parent span (#613): how many runs, and the longest. Only spans carry it. */
  repeats?: { runs: number; max_run: number }
  summary: string | null; procedure: string | null; tags: Record<string, string>; truncated: boolean
}
/** `servers` are the database servers the window came from (statistics are per server, and replicas differ); `dealloc` is the pg_stat_statements entries evicted, `overflow` the calls MySQL counted under no digest: queries that ran but are in no row. */
export type QueryImport = {
  format: QueryFormat; source: string; window: { from: string; to: string }; queries: QueryRow[]; skipped: number
  servers: string[]; dealloc: number | null; overflow: { calls: number; total_ms: number } | null
}
type Read = Omit<QueryImport, 'format' | 'source' | 'servers' | 'dealloc' | 'overflow'> & Partial<Pick<QueryImport, 'servers' | 'dealloc' | 'overflow'>>
type Meta = { summary?: string | null; procedure?: string | null; tags?: Record<string, string>; truncated?: boolean; op?: string; collection?: string }

/** Sentry's N+1 detector counts five or more sequential similar spans under one parent. */
export const REPEAT_MIN = 5
const MAX_FILE = 256 * 1024 * 1024, MAX_STATEMENT = 65536
const bad = (file: string, format: string, why: string) => new ProofmeshError('INVALID_ARGUMENT', `Cannot read ${file} as ${format}: ${why}`)

/** Rows of one statement and site, built from every duration seen (OTLP spans, slow-log entries): nearest-rank percentiles. */
function timed(statement: string, site: string | null, evidence: QueryRow['site_evidence'], ms: number[], meta: Meta = {}, repeats?: QueryRow['repeats']): QueryRow {
  const sorted = [...ms].sort((a, b) => a - b), total = sorted.reduce((a, b) => a + b, 0)
  const at = (p: number) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!
  const n = normalise(statement), s = shape(n), collection = meta.collection?.split('.').pop()?.toLowerCase()
  // db.collection.name beats the table found by pattern; a statement that names several tables keeps the list, with the collection among them.
  const tables = collection ? (s.tables.length > 1 ? [...new Set([...s.tables, collection])].sort() : [collection]) : s.tables
  const op = meta.op && /^[A-Za-z_]{1,32}$/.test(meta.op) ? meta.op.toLowerCase() : s.op
  return { fingerprint: fingerprint(n), statement: n, ...s, op, tables, summary: meta.summary ?? null, procedure: meta.procedure ?? null, tags: meta.tags ?? {}, truncated: meta.truncated ?? false, calls: sorted.length, total_ms: total, mean_ms: total / sorted.length, min_ms: sorted[0]!, max_ms: sorted.at(-1)!, p50_ms: at(50), p95_ms: at(95), p99_ms: at(99), site, ...(evidence ? { site_evidence: evidence } : {}), ...(repeats ? { repeats } : {}) }
}

function otlp(file: string, spanLimit = 5_000_000): Read {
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
  const groups = new Map<string, { statement: string; site: string | null; evidence?: QueryRow['site_evidence']; meta: Meta; ms: number[]; repeats?: QueryRow['repeats'] }>()
  const siblings = new Map<string, Array<{ start: bigint; end: bigint; key: string }>>()
  const servers = new Set<string>()
  let skipped = 0, from: bigint | undefined, to: bigint | undefined
  for (const { span, start, end } of spans.values()) {
    from = from === undefined || start < from ? start : from
    to = to === undefined || end > to ? end : to
    const collection = text(span, 'db.collection.name', 'db.sql.table'), operation = text(span, 'db.operation.name', 'db.operation'), procedure = text(span, 'db.stored_procedure.name')
    const summary = text(span, 'db.query.summary')
    // A span without query text (the default of current instrumentation) is still a query: its summary, its stored procedure, or its operation and collection stand for it.
    const given = text(span, 'db.statement', 'db.query.text'), statement = given ?? summary ?? (procedure && `call ${procedure}`) ?? (operation && collection && `${operation} ${collection}`)
    if (!statement) continue
    if (statement.length > MAX_STATEMENT) { skipped++; continue }
    const host = text(span, 'server.address', 'net.peer.name'), port = span.attributes?.find((a) => a.key === 'server.port')?.value
    if (host) servers.add(host.slice(0, 200) + (port && (port.intValue ?? port.stringValue) ? ':' + (port.intValue ?? port.stringValue) : ''))
    const tags = given ? sqlcommenter(given) : {}
    // The span's own code attributes, else a sqlcommenter comment, else those of the nearest named ancestor: instrumentation names the driver call, the application names its caller.
    let site = spanName(span), evidence: QueryRow['site_evidence'] = site ? 'span' : undefined
    if (!site && (site = commentSite(tags) ?? undefined)) evidence = 'comment'
    for (let p = span, i = 0; !site && p.parentSpanId && i < 8; i++) {
      const parent = spans.get(p.traceId.toLowerCase() + ':' + p.parentSpanId.toLowerCase())?.span
      if (!parent) break
      site = spanName(parent)
      evidence = site ? 'parent_span' : undefined
      p = parent
    }
    const key = JSON.stringify([normalise(statement), site ?? null])
    const meta: Meta = { summary: summary && normalise(summary).slice(0, 200), procedure: procedure?.slice(0, 200), tags, truncated: !!given && truncated(given), collection, op: operation }
    const g = groups.get(key) ?? { statement, site: site ?? null, evidence, meta, ms: [] }
    g.meta.truncated ||= meta.truncated
    g.ms.push(Number(end - start) / 1e6)
    groups.set(key, g)
    if (span.parentSpanId) { const k = span.traceId.toLowerCase() + ':' + span.parentSpanId.toLowerCase(), l = siblings.get(k) ?? []; l.push({ start, end, key }); siblings.set(k, l) }
  }
  // A run: queries of one parent, in start order, the same statement each time and none overlapping the one before (parallel queries are not sequential).
  for (const list of siblings.values()) {
    list.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
    for (let i = 0; i < list.length;) {
      let j = i + 1
      while (j < list.length && list[j]!.key === list[i]!.key && list[j]!.start >= list[j - 1]!.end) j++
      if (j - i >= REPEAT_MIN) { const g = groups.get(list[i]!.key)!, r = g.repeats ?? { runs: 0, max_run: 0 }; g.repeats = { runs: r.runs + 1, max_run: Math.max(r.max_run, j - i) } }
      i = j
    }
  }
  const iso = (ns: bigint) => new Date(Number(ns / 1000000n)).toISOString()
  return { window: { from: iso(from!), to: iso((to! + 999999n) / 1000000n * 1000000n) }, skipped, servers: [...servers].sort(), queries: [...groups.values()].map((g) => timed(g.statement, g.site, g.evidence, g.ms, g.meta, g.repeats)) }
}

/** Fields of CSV text: quoted fields may hold commas, quotes (doubled) and line breaks. */
export function csv(text: string): string[][] {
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

type Stat = { name: string; text: string; calls: string[]; total: string[]; min: string[]; max: string[]; scale: number }
const STATS: Record<'pg-stat-statements' | 'mysql-digest', Stat> = {
  'pg-stat-statements': { name: 'a pg_stat_statements export', text: 'query', calls: ['calls'], total: ['total_exec_time', 'total_time'], min: ['min_exec_time', 'min_time'], max: ['max_exec_time', 'max_time'], scale: 1 },
  // events_statements_summary_by_digest times are picoseconds.
  'mysql-digest': { name: 'a MySQL events_statements_summary_by_digest export', text: 'digest_text', calls: ['count_star'], total: ['sum_timer_wait'], min: ['min_timer_wait'], max: ['max_timer_wait'], scale: 1e9 },
}

/** A statistics export: pg_stat_statements rows (keyed by text, never by queryid, which differs per server, role and version) or MySQL digest rows. A JSON object may also give `server` and, for Postgres, `dealloc` from pg_stat_statements_info; MySQL's row with no digest counts the statements that overflowed the digest table. */
function stats(file: string, format: keyof typeof STATS): Read {
  const spec = STATS[format], text = fs.readFileSync(file, 'utf8')
  let rows: Array<Record<string, unknown>>, info: Record<string, unknown> = {}
  if (/^\s*[[{]/.test(text)) {
    const doc = JSON.parse(text)
    if (!Array.isArray(doc) && doc) info = doc
    rows = Array.isArray(doc) ? doc : doc?.rows
  } else {
    const [head, ...body] = csv(text)
    rows = body.map((r) => Object.fromEntries(head!.map((h, i) => [h.trim(), r[i]])))
  }
  if (!Array.isArray(rows)) throw bad(file, spec.name, 'expected a JSON array of rows, an object with rows, or CSV with a header')
  const count = (v: unknown, what: string) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0) throw bad(file, spec.name, `${what} is not a non-negative number`)
    return n
  }
  const num = (r: Record<string, unknown>, keys: string[], scale = 1) => {
    const v = keys.map((k) => r[k]).find((x) => x !== undefined && x !== null && x !== '')
    return v === undefined ? undefined : count(v, keys[0]!) / scale
  }
  if (info.server !== undefined && (typeof info.server !== 'string' || !info.server)) throw bad(file, spec.name, 'server is not a string')
  const dealloc = format === 'pg-stat-statements' && info.dealloc !== undefined ? count(info.dealloc, 'dealloc') : null
  const merged = new Map<string, QueryRow>()
  let skipped = 0, overflow = null as QueryImport['overflow']
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) throw bad(file, spec.name, 'a row is not an object')
    const r = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]))
    const calls = num(r, spec.calls), total = num(r, spec.total, spec.scale)
    if (calls === undefined || total === undefined || !Number.isInteger(calls)) throw bad(file, spec.name, `a row needs integer ${spec.calls[0]} and ${spec.total[0]}`)
    if (format === 'mysql-digest' && (r.digest === undefined || r.digest === null || r.digest === '' || String(r.digest).toUpperCase() === 'NULL')) {
      overflow = { calls: (overflow?.calls ?? 0) + calls, total_ms: (overflow?.total_ms ?? 0) + total }
      continue
    }
    const query = r[spec.text]
    if (typeof query !== 'string') throw bad(file, spec.name, 'a row has no query text')
    if (calls === 0 || query.length > MAX_STATEMENT || query.startsWith('<insufficient privilege>')) { skipped++; continue }
    const sql = format === 'mysql-digest' ? query.replace(/`/g, '') : query
    const n = normalise(sql), min = num(r, spec.min, spec.scale) ?? null, max = num(r, spec.max, spec.scale) ?? total / calls, cut = truncated(sql)
    const had = merged.get(fingerprint(n))
    if (had) {
      had.calls += calls; had.total_ms += total; had.mean_ms = had.total_ms / had.calls; had.truncated ||= cut
      had.min_ms = had.min_ms === null || min === null ? null : Math.min(had.min_ms, min); had.max_ms = Math.max(had.max_ms, max)
    } else merged.set(fingerprint(n), { fingerprint: fingerprint(n), statement: n, ...shape(n), calls, total_ms: total, mean_ms: total / calls, min_ms: min, max_ms: max, p50_ms: null, p95_ms: null, p99_ms: null, site: null, summary: null, procedure: null, tags: {}, truncated: cut })
  }
  const mtime = fs.statSync(file).mtime.toISOString()
  return { window: { from: mtime, to: mtime }, skipped, queries: [...merged.values()], servers: typeof info.server === 'string' ? [info.server] : [], dealloc, overflow }
}

export const STAMP = /^(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?: ?(?:Z|UTC|[+-]\d\d(?::?\d\d)?))?)/
const ENTRY = /(?:LOG|DEBUG\d?|INFO|NOTICE):\s+duration: ([\d.]+) ms\s+(?:statement|(?:execute|parse|bind) [^:]*):\s?(.*)$/

function slowLog(file: string): Read {
  const entries: Array<{ ms: number; sql: string; at?: number }> = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^\s/.test(line) && entries.length) { entries.at(-1)!.sql += '\n' + line; continue }
    const m = ENTRY.exec(line)
    if (!m) continue
    const at = Date.parse((STAMP.exec(line)?.[1] ?? '').replace(' UTC', 'Z'))
    entries.push({ ms: Number(m[1]), sql: m[2]!, ...(Number.isNaN(at) ? {} : { at }) })
  }
  if (!entries.length) throw bad(file, 'a Postgres slow-query log', 'no "duration: N ms statement: ..." entries')
  const groups = new Map<string, { sql: string; site: string | null; meta: Meta; ms: number[] }>()
  let skipped = 0
  for (const e of entries) {
    if (e.sql.length > MAX_STATEMENT || !Number.isFinite(e.ms)) { skipped++; continue }
    const tags = sqlcommenter(e.sql), site = commentSite(tags), k = JSON.stringify([normalise(e.sql), site]), g = groups.get(k) ?? { sql: e.sql, site, meta: { tags, truncated: false }, ms: [] }
    g.meta.truncated ||= truncated(e.sql)
    g.ms.push(e.ms); groups.set(k, g)
  }
  const times = entries.flatMap((e) => (e.at === undefined ? [] : [e.at]))
  const mtime = fs.statSync(file).mtime.toISOString()
  const window = times.length ? { from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString() } : { from: mtime, to: mtime }
  return { window, skipped, queries: [...groups.values()].map((g) => timed(g.sql, g.site, g.site ? 'comment' : undefined, g.ms, g.meta)) }
}

/** Reads and validates a query file. A window the person gives replaces the one the file implies. */
export function readQueries(file: string, format: QueryFormat, o: { source?: string; from?: string; to?: string; server?: string } = {}): QueryImport {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ProofmeshError('INVALID_ARGUMENT', `${file} is not a file`)
  if (fs.statSync(file).size > MAX_FILE) throw bad(file, format, `larger than ${MAX_FILE / 1024 / 1024} MiB`)
  let read: Read
  try {
    read = { 'otlp-json': otlp, 'pg-stat-statements': (f: string) => stats(f, 'pg-stat-statements'), 'mysql-digest': (f: string) => stats(f, 'mysql-digest'), 'slow-log': slowLog }[format](file)
  } catch (e) {
    throw e instanceof ProofmeshError ? e : bad(file, format, (e as Error).message)
  }
  const window = { from: o.from ?? read.window.from, to: o.to ?? read.window.to }
  const imported: QueryImport = { format, source: o.source ?? path.basename(file).replace(/\.[^.]*$/, ''), servers: [], dealloc: null, overflow: null, ...read, ...(o.server ? { servers: [o.server] } : {}), window }
  if (Number.isNaN(Date.parse(window.from)) || Number.isNaN(Date.parse(window.to))) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window must be RFC 3339 date-times`)
  if (Date.parse(window.from) > Date.parse(window.to)) throw new ProofmeshError('INVALID_ARGUMENT', `${file}: the window starts after it ends`)
  const { skipped, ...stored } = imported
  const problem = check('observations/queries.0.1.schema.json', stored)
  if (problem) throw bad(file, format, problem)
  return imported
}
