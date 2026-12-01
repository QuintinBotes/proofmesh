// query_set (#588): one call asks a query of many subjects across many repositories and answers one aggregated row per subject and
// repository, so a caller that holds X items does not loop X x N calls. Each row is the ordinary single-subject query's own totals;
// its drill is the exact call that lists the detail rows, so the single-subject forms are untouched.
import { ProofmeshError } from '../core/errors.js'
import type { Envelope, Limits, QuerySetData } from '../core/generated.js'
import { queryId } from '../core/hash.js'
import { applyLimits } from '../core/limits.js'
import { ENVELOPE_VERSION, check } from '../core/schemas.js'
import { Catalog } from '../meshstore/catalog.js'
import { runTool } from './tools.js'

type Row = QuerySetData['rows'][number]
type Subject = string | { name?: string; path: string }
type Counts = Record<string, number>
const STOPS = ['max_rows', 'max_depth', 'max_bytes', 'timeout'] as const
// The sub-query's own subject, repository, snapshot, cursor and envelope are the set's to choose.
const OWNED = ['subject_id', 'subject_ids', 'path', 'paths', 'practice', 'repository_id', 'snapshot_id', 'cursor', 'envelope']
const invalid = (message: string): never => { throw new ProofmeshError('INVALID_ARGUMENT', message) }

const label = (s: Subject) => (typeof s === 'string' ? s : s.name ? `${s.path}#${s.name}` : s.path)
function subjectInput(tool: string, s: Subject): Record<string, unknown> {
  if (tool === 'find_practice') return typeof s === 'string' ? { practice: s } : invalid('find_practice subjects are practice names')
  const symbol = typeof s === 'string' ? s : s.name ? { name: s.name, path: s.path } : undefined
  if (tool === 'get_relationships') return symbol ? { subject_id: symbol } : { path: (s as { path: string }).path }
  return symbol ? { subject_ids: [symbol] } : { paths: [(s as { path: string }).path] }
}

/** The headline count and the counts a tool's totals carry, from its answer. */
function countsOf(tool: string, data: Record<string, any>): { count: number; counts: Counts } {
  const t = data.totals
  if (tool === 'analyze_impact') return { count: t.dependents, counts: { dependents: t.dependents, ...t.by_basis } }
  if (tool === 'find_tests') return { count: t.tests, counts: { tests: t.tests, executing: t.executing, ...t.by_basis } }
  if (tool === 'get_relationships') return { count: t.in + t.out, counts: { in: t.in, out: t.out, ...t.by_basis } }
  return { count: t.sites, counts: { sites: t.sites, covered: t.covered, uncovered: t.uncovered, unknown: t.unknown } }
}

export function querySet(dataDir: string, input: Record<string, unknown>): Envelope {
  const { applied, limitations: clampNotes } = applyLimits(input.limits as Limits | undefined)
  const deadline = Date.now() + applied.timeout_ms, tool = String(input.tool)
  if (input.workspace !== undefined && input.repository_ids !== undefined) invalid('give workspace or repository_ids, not both')
  const options = (input.input ?? {}) as Record<string, unknown>
  for (const k of OWNED) if (k in options) invalid(`input.${k} is chosen by query_set; leave it out`)
  const subjects = (input.subjects as Subject[]).map((s) => ({ label: label(s), args: subjectInput(tool, s) }))
  // A malformed question is refused whole; only a subject a repository lacks is a row.
  for (const s of subjects) {
    const problem = check(`tools/${tool}.input.schema.json`, { ...options, ...s.args })
    if (problem) invalid(`invalid ${tool} input for subject ${s.label}: ${problem}`)
  }
  const catalog = Catalog.open(dataDir)
  try {
    const repos = input.workspace !== undefined ? catalog.workspace(String(input.workspace)).members.map((id) => catalog.repository(id))
      : input.repository_ids !== undefined ? (input.repository_ids as string[]).map((id) => catalog.resolveRepository(id)) : catalog.repositories()
    repos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
    const stop = new Set<(typeof STOPS)[number]>()
    const rows: Row[] = [], unreached: Array<{ repository_id: string; subject: string }> = []
    for (const repo of repos) {
      const snapshot = catalog.currentSnapshot(repo.id)
      for (const s of subjects) {
        const base = { repository_id: repo.id, repository: repo.name, subject: s.label }
        // shortcut: a set is answered pair by pair on one thread, each pair as the single query would; run them in parallel if wide sets prove slow.
        if (rows.length >= applied.max_rows) { stop.add('max_rows'); unreached.push({ repository_id: repo.id, subject: s.label }); continue }
        if (Date.now() > deadline) { stop.add('timeout'); unreached.push({ repository_id: repo.id, subject: s.label }); continue }
        if (!snapshot) { rows.push({ ...base, status: 'no_snapshot' }); continue }
        const asked = { ...options, ...s.args, repository_id: repo.id }
        try {
          const env = runTool(dataDir, tool, { ...asked, envelope: 'compact' })
          const { count, counts } = countsOf(tool, env.data as Record<string, any>)
          for (const r of env.completion.stop_reasons) stop.add(r)
          const { next_cursor } = env.completion
          rows.push({ ...base, status: 'answered', snapshot_id: env.snapshot?.id ?? snapshot.id, count, counts, truncated: env.completion.truncated, stop_reasons: env.completion.stop_reasons, query_id: env.query_id, next_cursor,
            drill: { tool, input: { ...asked, ...(tool === 'find_practice' ? {} : { snapshot_id: env.snapshot?.id ?? snapshot.id }) } } })
        } catch (e) {
          if (!(e instanceof ProofmeshError)) throw e
          rows.push({ ...base, status: e.code === 'NOT_FOUND' ? 'not_found' : 'refused', message: e.message })
        }
      }
    }
    const limitations = [...clampNotes, 'One row per subject and repository; counts are the totals of the single-subject query, and drill is the call that lists its detail rows (next_cursor, where the tool pages, continues it). The set does not page: ask the not_reached subjects again as a smaller set.']
    for (const r of rows) if (r.status === 'no_snapshot') limitations.push(`${r.repository} has no published snapshot, so its subjects are unknown; index it.`)
    const build = (): Envelope => {
      const count = (status: Row['status']) => rows.filter((r) => r.status === status).length
      const grouped = new Map<string, string[]>()
      for (const u of unreached) grouped.set(u.repository_id, [...(grouped.get(u.repository_id) ?? []), u.subject])
      const data: QuerySetData = { tool, totals: { pairs: rows.length + unreached.length, answered: count('answered'), not_found: count('not_found'), refused: count('refused'), no_snapshot: count('no_snapshot'), not_reached: unreached.length, count: rows.reduce((n, r) => n + (r.count ?? 0), 0) },
        rows, not_reached: [...grouped].map(([repository_id, subjects]) => ({ repository_id, subjects })) }
      const truncated = stop.size > 0 || rows.some((r) => r.truncated)
      return {
        schema_version: ENVELOPE_VERSION, query_id: queryId(), tool: 'query_set', snapshot: null, freshness: { mode: 'snapshot', status: 'catalog' }, coverage: null, data: data as never, evidence_ids: [],
        unresolved: { count: 0, scope: 'query', sample: [], by_reason: {} },
        completion: { truncated, stop_reasons: STOPS.filter((s) => stop.has(s)), timed_out: stop.has('timeout'), next_cursor: null },
        limits: { requested: (input.limits as Limits | undefined) ?? {}, applied }, limitations,
        ...(input.envelope === 'compact' ? { envelope: 'compact' as const } : {}),
      }
    }
    // The budget is the whole answer's: the last rows go first and are listed as not reached.
    const size = (e: Envelope) => Buffer.byteLength(JSON.stringify(e))
    let out = build()
    while (size(out) > applied.max_bytes && rows.length) {
      const last = rows.pop()!
      unreached.unshift({ repository_id: last.repository_id, subject: last.subject }); stop.add('max_bytes')
      out = build()
    }
    if (size(out) > applied.max_bytes) throw new ProofmeshError('INVALID_ARGUMENT', `max_bytes ${applied.max_bytes} is too small for a query_set answer; its envelope alone takes ${size(out)} bytes`, { detail: 'max_bytes_too_small', max_bytes: applied.max_bytes, needed: size(out) })
    return out
  } finally {
    catalog.close()
  }
}
