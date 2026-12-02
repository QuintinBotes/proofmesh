// Size and complexity on every function, method and constructor (#259, FR2300, FR2301): counted at seal time on the Tree-sitter tree by
// the syntax adapter's metrics process, whatever tier declared the symbol, so a tier upgrade never moves a number. Raw measures, no score.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import readline from 'node:readline'
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'

/** Part of a snapshot's analysis versions: a changed definition rebuilds. */
export const METRICS_VERSION = 1
export const METRICS = ['lines', 'statements', 'cyclomatic', 'max_nesting', 'params'] as const
export type Metric = typeof METRICS[number]
export const MEASURED_KINDS = ['function', 'method', 'constructor']
/** The languages adapters/syntax/src/metrics.ts maps; a function in any other has every metric not_available (FR2301). */
export const METRIC_LANGUAGES = ['typescript', 'javascript', 'python', 'go', 'java', 'csharp', 'rust']
/** The metrics process answers file by file; this long with no answer, it is stopped and the files left are not measured. */
const IDLE_MS = 60000
/** The source text sent ahead of the metrics process's answers, at most (and at least one file). */
const WINDOW_BYTES = 8 * 1024 * 1024
const marks = (n: number) => Array(n).fill('?').join(', ')

export function metricsEntry(): string | undefined {
  try { return createRequire(import.meta.url).resolve('@proofmesh/adapter-syntax/metrics') } catch { return undefined }
}

type Span = { id: string; start_byte: number; end_byte: number; start_line: number }
const spanKey = (s: Omit<Span, 'id'>) => `${s.start_byte}:${s.end_byte}:${s.start_line}`

/** What startMetrics returns: finish waits for the counts and writes them; stop ends the process when the index fails first. */
export type Measuring = { finish: (progress?: (done: number, total: number) => void) => Promise<string[]>; stop: () => void }

/**
 * Fills the metric columns of each measured symbol. A file whose content and spans are those of the `previous` snapshot keeps its
 * counts, so an index after a small edit parses only what changed. Returns the paths left unmeasured because the process failed.
 */
export async function fillMetrics(db: Database.Database, store: EvidenceStore, previous?: Database.Database, entry = metricsEntry(), only?: Set<string>, progress?: (done: number, total: number) => void): Promise<string[]> {
  return startMetrics(db, store, previous, entry, only).finish(progress)
}

/**
 * Reads the spans to measure and starts the metrics process on them now; finish() writes the counts. The process measures while the
 * caller writes other stages (#624), so files are sent ahead up to `windowBytes` of text: the process has work while the caller cannot
 * answer it, and neither process queues more of the repository's source text than that. The silence limit runs from finish(), since
 * answers wait unread while the caller writes.
 */
export function startMetrics(db: Database.Database, store: EvidenceStore, previous?: Database.Database, entry = metricsEntry(), only?: Set<string>, windowBytes = WINDOW_BYTES): Measuring {
  const files = (db.prepare(`select f.id, f.path, f.language, f.content_hash from file f where f.content_hash is not null and f.language in (${marks(METRIC_LANGUAGES.length)})
    and exists (select 1 from symbol s where s.file_id = f.id and s.kind in (${marks(MEASURED_KINDS.length)})) order by f.path`).all(...METRIC_LANGUAGES, ...MEASURED_KINDS) as Array<{ id: string; path: string; language: string; content_hash: string }>).filter((f) => !only || only.has(f.id))
  const spans = db.prepare(`select id, start_byte, end_byte, start_line from symbol where file_id = ? and kind in (${marks(MEASURED_KINDS.length)}) order by start_byte, id`)
  const counted = (d: Database.Database) => { try { return hasMetrics(d) && JSON.parse((d.prepare("select value from meta where key = 'identity'").get() as { value: string }).value).metrics === METRICS_VERSION } catch { return false } }
  const before = previous && counted(previous) ? previous.prepare(`select s.start_byte, s.end_byte, s.start_line, ${METRICS.join(', ')} from symbol s join file f on f.id = s.file_id where f.path = ? and f.content_hash = ? and s.kind in (${marks(MEASURED_KINDS.length)})`) : undefined
  const found = new Map<string, number[]>(), todo: Array<typeof files[number] & { spans: Span[] }> = []
  for (const f of files) {
    const want = spans.all(f.id, ...MEASURED_KINDS) as Span[]
    const had = new Map((before?.all(f.path, f.content_hash, ...MEASURED_KINDS) as Array<Omit<Span, 'id'> & Record<string, number | null>> | undefined ?? []).map((r) => [spanKey(r), r]))
    if (!had.size || !want.every((w) => had.has(spanKey(w)))) { todo.push({ ...f, spans: want }); continue }
    for (const w of want) { const r = had.get(spanKey(w))!; if (r.lines !== null) found.set(w.id, METRICS.map((m) => r[m] as number)) }
  }
  const reused = files.length - todo.length
  if (!todo.length || !entry) return { stop: () => {}, finish: async (progress) => { progress?.(0, files.length); progress?.(reused, files.length); return write(db, found, todo.map((f) => f.path)) } }
  const answered = new Set<string>()
  let report: ((done: number, total: number) => void) | undefined, idle = () => {}, stop = () => {}
  const running = new Promise<void>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try { child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } }) } catch { return resolve() }
    let timer: NodeJS.Timeout | undefined, armed = false, closed = false
    let next = 0, lastProgress = Date.now(), failure: { error: unknown } | undefined
    const flight: Array<{ path: string; bytes: number }> = []
    let bytes = 0
    stop = () => { child.kill('SIGKILL') }
    const sendNext = () => {
      try {
        while (next < todo.length && (!flight.length || bytes < windowBytes)) {
          const f = todo[next++]!
          const text = store.read(f.content_hash)
          if (!text) continue
          flight.push({ path: f.path, bytes: text.length })
          bytes += text.length
          // readline also ends a line at U+2028 and U+2029, which JSON leaves raw in a string; escaped, a raw string holding one is not cut in two (#776).
          child.stdin!.write(`${JSON.stringify({ path: f.path, language: f.language, text: text.toString('utf8'), spans: f.spans }).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`)}\n`)
        }
        if (!flight.length) child.stdin!.end()
      } catch (error) {
        failure = { error }
        stop()
      }
    }
    // Armed by finish(); a process that has closed by then needs no limit.
    idle = () => { if (closed) return; armed = true; clearTimeout(timer); timer = setTimeout(stop, IDLE_MS) }
    readline.createInterface({ input: child.stdout! }).on('error', stop).on('line', (l) => {
      try {
        const r = JSON.parse(l) as { path: string; metrics: Record<string, number[] | null> }
        // Answers come in the order the files were sent.
        if (r.path !== flight[0]?.path) return
        bytes -= flight.shift()!.bytes
        for (const [id, m] of Object.entries(r.metrics)) if (m) found.set(id, m)
        answered.add(r.path)
      } catch { return }
      const now = Date.now()
      if (answered.size === todo.length || now - lastProgress >= 1000) {
        lastProgress = now
        try { report?.(reused + answered.size, files.length) } catch (error) {
          failure = { error }
          stop()
          return
        }
      }
      if (armed) idle()
      sendNext()
    })
    // 'close', not 'exit': answers still in the pipe are read first.
    child.on('close', () => {
      closed = true
      clearTimeout(timer)
      process.off('exit', stop)
      if (failure) reject(failure.error)
      else resolve()
    })
    child.on('error', () => {})
    child.stdin!.on('error', stop)
    process.once('exit', stop)
    sendNext()
  })
  running.catch(() => {})
  return {
    stop: () => stop(),
    finish: async (progress) => {
      report = progress
      progress?.(0, files.length)
      progress?.(reused + answered.size, files.length)
      idle()
      await running
      progress?.(reused + answered.size, files.length)
      return write(db, found, todo.filter((f) => !answered.has(f.path)).map((f) => f.path))
    },
  }
}

function write(db: Database.Database, found: Map<string, number[]>, unmeasured: string[]): string[] {
  const set = db.prepare(`update symbol set ${METRICS.map((m) => `${m} = ?`).join(', ')} where id = ?`)
  db.transaction(() => { for (const [id, m] of found) set.run(...m, id) })()
  return unmeasured
}

/** Whether the snapshot was sealed with metrics (format 0.18); an older file has no such columns. */
export const hasMetrics = (db: Database.Database): boolean => db.prepare("select 1 from pragma_table_info('symbol') where name = 'cyclomatic'").get() !== undefined
export type Metrics = Record<Metric, number | 'not_available'>
/** A measured symbol's metrics, each `not_available` where none was counted (FR2301); undefined for any other kind. */
export function metricsOf(db: Database.Database, ids: string[]): Map<string, Metrics> {
  const out = new Map<string, Metrics>()
  if (!ids.length) return out
  const sealed = hasMetrics(db)
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    for (const r of db.prepare(`select id, ${METRICS.map((m) => (sealed ? m : `null as ${m}`)).join(', ')} from symbol where id in (${marks(chunk.length)}) and kind in (${marks(MEASURED_KINDS.length)})`).all(...chunk, ...MEASURED_KINDS) as Array<Record<string, string | number | null>>) {
      out.set(r.id as string, Object.fromEntries(METRICS.map((m) => [m, r[m] ?? 'not_available'])) as Metrics)
    }
  }
  return out
}
