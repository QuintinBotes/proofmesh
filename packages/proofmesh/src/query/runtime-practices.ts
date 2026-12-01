// Runtime observations joined to practice sites (#586): a protection configured but never seen to run, and an unprotected site among the hottest.
// It reads the imported call observations (observations/calls.ts) and imports nothing. Traces are sampled and an import records no rate, so every
// verdict names its window and call count, and with too little evidence it is unknown, never no.
import type Database from 'better-sqlite3'
import type { FindPracticeData } from '../core/generated.js'
import type { Catalog, RepositoryRow } from '../meshstore/catalog.js'
import { liveDuring, snapshotCommit } from '../observations/deploys.js'
import { runtimeCalls } from '../observations/calls.js'

export type Runtime = NonNullable<FindPracticeData['repositories'][number]['runtime']>
export type RuntimeSite = { path: string; line: number; in: string; site: string; coverage: 'covered' | 'uncovered' | 'unknown'; evidence_id: string }

export const hasObservations = (catalog: Catalog) => !!catalog.db.prepare('select 1 from observation_call limit 1').get()
export const NO_OBSERVATIONS = 'No runtime call observations are imported (observe import), so nothing says whether any site is exercised.'

/** The sites' runtime verdicts for one repository. A site's calls are those from its function that name its line, else those into its function. */
export function joinRuntime(catalog: Catalog, repo: RepositoryRow, db: Database.Database, sites: RuntimeSite[], input: Record<string, unknown>, maxRows: number, visit?: (site: RuntimeSite, calls: number, hot: boolean) => void): Runtime {
  const minCalls = Number(input.runtime_min_calls ?? 100), hotTop = Number(input.runtime_hot ?? 5)
  const all = runtimeCalls(catalog, repo.id, db), current = all.filter((c) => !c.stale)
  const calls = current.reduce((n, c) => n + c.count, 0), enough = calls >= minCalls
  const from = current.map((c) => c.window.from).sort()[0], to = current.map((c) => c.window.to).sort().at(-1)
  const counted = sites.map((s) => {
    const own = (e: { repository_id: string; path: string; name: string }) => e.repository_id === repo.id && e.path === s.path && e.name === s.in
    const named = current.filter((c) => own(c.from) && c.site === `${s.path}:${s.line}`)
    return { s, calls: (named.length ? named : current.filter((c) => own(c.to))).reduce((n, c) => n + c.count, 0) }
  })
  const hot = new Set(counted.filter((c) => c.calls > 0).sort((a, b) => b.calls - a.calls || (a.s.path < b.s.path ? -1 : a.s.path > b.s.path ? 1 : a.s.line - b.s.line)).slice(0, hotTop).map((c) => c.s))
  if (visit) for (const c of counted) visit(c.s, c.calls, hot.has(c.s))
  const claim = (of: typeof counted, holds: (c: (typeof counted)[number]) => boolean) => {
    const yes = enough ? of.filter(holds) : []
    return { yes: yes.length, no: enough ? of.length - yes.length : 0, unknown: enough ? 0 : of.length,
      sites: yes.slice(0, maxRows).map(({ s, calls }) => ({ path: s.path, line: s.line, in: s.in, site: s.site, calls, evidence_id: s.evidence_id })) }
  }
  const never = claim(counted.filter((c) => c.s.coverage === 'covered'), (c) => c.calls === 0)
  const unprotected = claim(counted.filter((c) => c.s.coverage === 'uncovered'), (c) => hot.has(c.s))
  // A site of unknown coverage cannot be called unprotected, however many calls there are.
  unprotected.unknown += counted.filter((c) => c.s.coverage === 'unknown').length
  const note = !all.length ? `No imported observation covers ${repo.name}, so no site's runtime behaviour is known.`
    : !enough ? `${calls} observed call${calls === 1 ? '' : 's'} in ${from} to ${to} is under the ${minCalls} needed, so every verdict is unknown.`
    : `From ${calls} observed calls in ${from} to ${to}, sampling rate not recorded. A site with no observed calls may still run: traces are sampled and a call counts only between two indexed symbols.`
  return { observed: all.length > 0, window: from && to ? { from, to } : null, sources: [...new Set(current.map((c) => c.source))].sort(), sample_rate: null, deployed: from && to ? liveDuring(catalog.deployments(repo.id), { from, to }, snapshotCommit(db)) : null, calls, stale_calls: all.length - current.length,
    enough, min_calls: minCalls, hot_top: hotTop, configured_never_fires: never, unprotected_hot: unprotected, note }
}

/** The lists a size budget may cut, longest first. */
export const cuttable = (r: Runtime | undefined) => r ? [r.configured_never_fires.sites, r.unprotected_hot.sites] : []
