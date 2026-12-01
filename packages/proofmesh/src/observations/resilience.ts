// Breaker and retry metrics from a file a person provides (#593, FR4600 to FR4609): an OTLP metrics JSON export or a Prometheus text
// snapshot of Resilience4j (resilience4j.circuitbreaker.*, resilience4j.retry.calls) or Polly and Microsoft.Extensions.Resilience
// (resilience.polly.*). Nothing connects anywhere. Each component becomes calls through it and how often it fired; a metric label names a
// service only where the identity map (#590) declares that exact name.
import fs from 'node:fs'
import { ProofmeshError } from '../core/errors.js'
import type { Catalog, RepositoryRow, ResilienceInput } from '../meshstore/catalog.js'
import { loadServiceMap, servicesEmitting, servicesNamed } from '../services/identity.js'

export const METRIC_FORMATS = ['otlp-metrics', 'prometheus'] as const
export type MetricFormat = (typeof METRIC_FORMATS)[number]
type Telemetry = { namespace?: string; name: string }
type Point = { name: string; labels: Record<string, string>; value: number; start?: number; time?: number; telemetry?: Telemetry }
export type Component = { kind: 'breaker' | 'retry'; component: string; label: string; telemetry?: Telemetry; calls: number; fired: number; opened: boolean }
export type Metrics = { components: Component[]; samples: number; window: { from: string; to: string } | null }

const MAX_FILE = 256 * 1024 * 1024
const bad = (file: string, format: string, why: string) => new ProofmeshError('INVALID_ARGUMENT', `Cannot read ${file} as ${format}: ${why}`)
const norm = (s: string) => s.toLowerCase().replace(/[.\-]/g, '_')
const metric = (s: string) => norm(s).replace(/_(total|count)$/, '').replace(/_seconds$/, '')
const SERVICE = ['service_name', 'service', 'application', 'app']

function prometheus(file: string): Point[] {
  const out: Point[] = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+(-?\d+))?\s*$/.exec(line.trim())
    if (!m) throw bad(file, 'a Prometheus text snapshot', `not a sample line: ${line.slice(0, 80)}`)
    if (/_(sum|bucket|max|created)$/.test(m[1]!)) continue
    const value = Number(m[3])
    if (!Number.isFinite(value)) continue
    const labels: Record<string, string> = {}
    for (const l of (m[2] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) labels[norm(l[1]!)] = l[2]!.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c))
    out.push({ name: m[1]!, labels, value, ...(m[4] ? { time: Number(m[4]) } : {}) })
  }
  return out
}

type Attr = { key: string; value?: { stringValue?: string; intValue?: string | number; boolValue?: boolean; doubleValue?: number } }
const attrs = (a: Attr[] | undefined) => Object.fromEntries((a ?? []).map((x) => [norm(x.key), String(x.value?.stringValue ?? x.value?.intValue ?? x.value?.boolValue ?? x.value?.doubleValue ?? '')]))
const millis = (v: unknown) => (typeof v === 'string' || typeof v === 'number') && /^\d+$/.test(String(v)) && BigInt(String(v)) > 0n ? Number(BigInt(String(v)) / 1000000n) : undefined

function otlp(file: string): Point[] {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(doc?.resourceMetrics)) throw bad(file, 'OTLP metrics JSON', 'no resourceMetrics array')
  const out: Point[] = []
  for (const r of doc.resourceMetrics) {
    const res = attrs(r?.resource?.attributes), name = res.service_name || undefined
    const telemetry: Telemetry | undefined = name ? { ...(res.service_namespace ? { namespace: res.service_namespace } : {}), name } : undefined
    for (const scope of r?.scopeMetrics ?? [])
      for (const m of scope?.metrics ?? []) {
        const data = m.sum ?? m.gauge ?? m.histogram ?? m.exponentialHistogram
        for (const d of data?.dataPoints ?? []) {
          const value = Number(m.histogram || m.exponentialHistogram ? d.count : (d.asInt ?? d.asDouble))
          if (Number.isFinite(value)) out.push({ name: String(m.name), labels: attrs(d.attributes), value, start: millis(d.startTimeUnixNano), time: millis(d.timeUnixNano), ...(telemetry ? { telemetry } : {}) })
        }
      }
  }
  return out
}

/** Reads a metrics export into components: calls through each Resilience4j breaker or retry and Polly pipeline, and how often it fired. */
export function readMetrics(file: string, format: MetricFormat): Metrics {
  if (fs.statSync(file).size > MAX_FILE) throw bad(file, format, 'over 256 MiB')
  let points: Point[]
  try { points = format === 'prometheus' ? prometheus(file) : otlp(file) } catch (e) { throw e instanceof ProofmeshError ? e : bad(file, format, (e as Error).message) }
  const by = new Map<string, Component>(), pipelineCalls = new Map<string, number>(), rejected: Array<{ key: string; v: number }> = []
  const get = (kind: Component['kind'], component: string, p: Point) => {
    const label = p.telemetry ? `${p.telemetry.namespace ? p.telemetry.namespace + '/' : ''}${p.telemetry.name}` : (SERVICE.map((k) => p.labels[k]).find(Boolean) ?? '')
    const key = JSON.stringify([kind, component, label])
    return by.get(key) ?? by.set(key, { kind, component, label, ...(p.telemetry ? { telemetry: p.telemetry } : {}), calls: 0, fired: 0, opened: false }).get(key)!
  }
  let samples = 0
  for (const p of points) {
    const n = metric(p.name), l = p.labels, name = l.name ?? '', v = Math.round(p.value)
    const strategy = [l.resilience_pipeline_name, l.resilience_strategy_name].filter(Boolean).join('/')
    if (n === 'resilience4j_circuitbreaker_calls' && name) get('breaker', name, p).calls += v
    else if (n === 'resilience4j_circuitbreaker_not_permitted_calls' && name) { const c = get('breaker', name, p); c.calls += v; c.fired += v }
    else if (n === 'resilience4j_circuitbreaker_state' && name) { const c = get('breaker', name, p); if (p.value === 1 && ['open', 'forced_open', 'half_open'].includes(l.state ?? '')) c.opened = true }
    else if (n === 'resilience4j_retry_calls' && name) { const c = get('retry', name, p); c.calls += v; if (/(^|_)with_retry$/.test(l.kind ?? '') && !/without_retry$/.test(l.kind ?? '')) c.fired += v }
    else if (n === 'resilience_polly_pipeline_duration' && l.resilience_pipeline_name) pipelineCalls.set(l.resilience_pipeline_name, (pipelineCalls.get(l.resilience_pipeline_name) ?? 0) + v)
    else if (n === 'resilience_polly_strategy_events' && strategy) {
      const e = l.event_name ?? ''
      if (e === 'OnCircuitOpened') { const c = get('breaker', strategy, p); c.fired += v; c.opened = true }
      else if (e === 'OnCircuitHalfOpened' || e === 'OnCircuitClosed') get('breaker', strategy, p).opened = true
      else if (e === 'OnRetry') get('retry', strategy, p).fired += v
      else if (e === 'ExecutionRejected') rejected.push({ key: strategy, v })
      else continue
    } else continue
    samples++
  }
  // A rejection counts for a breaker only where the same strategy also reported a circuit event; a bulkhead or rate limiter rejects too.
  for (const r of rejected) for (const c of by.values()) if (c.kind === 'breaker' && c.component === r.key) c.fired += r.v
  // Polly emits no event for a strategy that never fired, so a Polly component is only ever one that did.
  for (const c of by.values()) if (!c.calls && pipelineCalls.size) c.calls = pipelineCalls.get(c.component.split('/')[0]!) ?? 0
  const times = points.flatMap((p) => (p.time ? [p.time] : [])), starts = points.flatMap((p) => (p.start ? [p.start] : []))
  const window = times.length ? { from: new Date(Math.min(...starts, ...times)).toISOString(), to: new Date(Math.max(...times)).toISOString() } : null
  return { components: [...by.values()].sort((a, b) => (a.kind + a.component + a.label < b.kind + b.component + b.label ? -1 : 1)), samples, window }
}

export type Mapped = { rows: ResilienceInput[]; unmapped: string[]; skipped: Array<{ label: string; why: string }>; elsewhere: Array<{ label: string; repository: string }> }

/** Rows for the catalog: a component whose service label the map declares goes to that service's repository; one with no declaration stays with `repo`, its label kept and no service claimed. */
export function mapComponents(catalog: Catalog, repo: RepositoryRow, components: Component[]): Mapped {
  const ids = new Set([repo.id, ...catalog.workspaces().filter((w) => w.members.includes(repo.id)).flatMap((w) => w.members)])
  const repos = catalog.repositories().filter((r) => ids.has(r.id))
  const map = loadServiceMap(catalog, repos)
  const out: Mapped = { rows: [], unmapped: [], skipped: [], elsewhere: [] }
  for (const c of components) {
    let owner = repo, service: string | null = null
    if (c.label) {
      const found = (c.telemetry ? servicesEmitting(map, c.telemetry) : []).length ? servicesEmitting(map, c.telemetry!) : servicesNamed(map, c.telemetry?.name ?? c.label)
      if (found.length > 1) { out.skipped.push({ label: c.label, why: `declared by ${found.map((s) => s.id).join(', ')}` }); continue }
      if (!found.length) { if (!out.unmapped.includes(c.label)) out.unmapped.push(c.label) }
      else {
        const target = repos.find((r) => r.name === found[0]!.repository)
        if (!target) { out.skipped.push({ label: c.label, why: `${found[0]!.id} is in ${found[0]!.repository}, not a repository in scope` }); continue }
        owner = target; service = found[0]!.id
        if (target.id !== repo.id) out.elsewhere.push({ label: c.label, repository: target.name })
      }
    }
    out.rows.push({ repository_id: owner.id, kind: c.kind, component: c.component, label: c.label, service, calls: c.calls, fired: c.fired, opened: c.opened })
  }
  return out
}
