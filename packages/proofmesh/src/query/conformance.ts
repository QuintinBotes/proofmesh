// check_conformance (#585): the standards a team declared (an ADR, a knowledge graph entry) set against the code. A rule names a practice
// (find_practice's definitions), a boundary (a rule of the repository's boundary rules) or a data-ownership rule, with a scope and a source;
// each site is compliant, violating or unknown, with evidence, and a violation is new when the previous snapshot had none like it.
// Read-only: a standards file is data, never executed.
import type Database from 'better-sqlite3'
import { parse } from 'yaml'
import { ProofmeshError } from '../core/errors.js'
import type { CheckConformanceData, Envelope, Limits } from '../core/generated.js'
import { queryId, sha256 } from '../core/hash.js'
import { applyLimits } from '../core/limits.js'
import { ENVELOPE_VERSION, validator } from '../core/schemas.js'
import { EvidenceStore } from '../evidence/store.js'
import { Catalog, type RepositoryRow, type SnapshotRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { checkBoundaries } from './boundaries.js'
import { parsePolicy, policyFile, type Policy } from './boundary-policy.js'
import { globs, type Practice, practiceSites, repositoryDefinitions, repositoryFile, starter } from './practices.js'
import { cuttable, hasObservations, joinRuntime, NO_OBSERVATIONS, type Runtime } from './runtime-practices.js'
import { isTestPath } from './tests.js'

type Rule = { id: string; title?: string; kind: 'practice' | 'boundary' | 'data-ownership'; practice?: string; boundary?: string; tables?: string[]; owner?: string; scope?: { repositories?: string[]; paths?: string[] }; source: { ref: string; date: string } }
type RuleRow = CheckConformanceData['rules'][number]
type Row = RuleRow['repositories'][number]
type Site = Row['sites'][number]
/** A site with the key that names it across snapshots: a function, a relationship or a table, never a line. */
type Found = Omit<Site, 'new'> & { key: string }
const STANDARDS = '.proofmesh/standards.yaml'
const RANK = { violating: 0, unknown: 1, compliant: 2 }
const UNKNOWN = 'found by name only: it may not be what the rule means'

function invalid(message: string): never { throw new ProofmeshError('INVALID_ARGUMENT', message) }
const matches = (patterns: string[] | undefined, value: string) => !patterns || globs(patterns).some((g) => g.test(value))
const inScope = (rule: Rule, repo: RepositoryRow) => !rule.scope?.repositories || rule.scope.repositories.some((r) => r === repo.id || r === repo.name)

function readStandards(repo: RepositoryRow): { rules: Rule[]; hash: string } | undefined {
  const text = repositoryFile(repo, STANDARDS)
  if (text === undefined) return undefined
  let value: unknown
  try { value = parse(text, { maxAliasCount: 0 }) } catch (e) { return invalid(`${repo.name}: ${STANDARDS}: ${(e as Error).message}`) }
  const valid = validator('standards/0.1.schema.json')
  if (!valid(value)) invalid(`${repo.name}: ${STANDARDS}: ${valid.errors![0]!.instancePath || '(root)'} ${valid.errors![0]!.message}`)
  return { rules: (value as { standards: Rule[] }).standards, hash: sha256(text) }
}

type Gaps = NonNullable<CheckConformanceData['gaps']>
type Verdict = Gaps['rows'][number]['static']
type Y = 'yes' | 'no' | 'unknown'
type GapFilter = { declared?: Y; static?: Y; observed?: Y; hot?: boolean }
const AXES = ['declared', 'static', 'observed'] as const
const tally = (rows: Array<Gaps['rows'][number]>, axis: (typeof AXES)[number]) => ({ yes: rows.filter((r) => r[axis].verdict === 'yes').length, no: rows.filter((r) => r[axis].verdict === 'no').length, unknown: rows.filter((r) => r[axis].verdict === 'unknown').length })

/** One row per practice site, the three verdicts side by side: required (the rule's scope), covered (the code), exercised (the imported calls). */
function gapRows(rule: Rule, by: string, repo: RepositoryRow, seen: ReturnType<typeof practiceSites>['sites'], runtime: Runtime | undefined, per: Map<string, { calls: number; hot: boolean }>): Gaps['rows'] {
  const known = !!runtime?.observed && runtime.enough
  return seen.map((s): Gaps['rows'][number] => {
    const required = matches(rule.scope?.paths, s.path), o = per.get(`${s.path}|${s.in}|${s.site}`)
    const declared: Verdict = { verdict: required ? 'yes' : 'no', detail: required ? `${rule.id} requires ${rule.practice}` : `${rule.id} does not scope ${s.path}`, evidence: { kind: 'standard', ref: `${by}:${STANDARDS}#${rule.id} (${rule.source.ref})`, evidence_id: null } }
    const stat: Verdict = { verdict: s.coverage === 'covered' ? 'yes' : s.coverage === 'uncovered' ? 'no' : 'unknown', evidence: { kind: s.basis, ref: `${s.path}:${s.line}`, evidence_id: s.evidence_id },
      detail: s.covered_by ? `covered by ${s.covered_by.pattern} at ${s.covered_by.path}:${s.covered_by.line}` : s.reason ?? `no ${rule.practice} cover` }
    const seenRun = known && o
    const observed = { verdict: seenRun ? (o.calls > 0 ? 'yes' : 'no') : 'unknown', calls: seenRun ? o.calls : null, hot: seenRun ? o.hot : null,
      detail: seenRun ? `${o.calls} observed call${o.calls === 1 ? '' : 's'}${o.hot ? ', among the hottest sites' : ''} (${runtime.window!.from} to ${runtime.window!.to}, sample rate ${runtime.sample_rate ?? 'not recorded'})` : runtime?.note ?? NO_OBSERVATIONS,
      evidence: seenRun ? { kind: 'runtime' as const, ref: `${runtime.sources.join(',')} ${runtime.window!.from}/${runtime.window!.to}`, evidence_id: null } : { kind: 'none' as const, ref: repo.name, evidence_id: null } } as Gaps['rows'][number]['observed']
    return { rule: rule.id, service: repo.name, repository_id: repo.id, site: { path: s.path, line: s.line, in: s.in, site: s.site }, declared, static: stat, observed }
  })
}

type Context = { store: EvidenceStore; repo: RepositoryRow; practice?: Practice; policy?: Policy; owner?: string; includeTests: boolean; deadline: number }

/** The sites of one rule in one snapshot, or undefined when the repository does not define the boundary rule. */
function evaluate(rule: Rule, c: Context, db: Database.Database, practiceSeen?: (sites: ReturnType<typeof practiceSites>['sites']) => void): Found[] | undefined {
  let found: Found[]
  if (rule.kind === 'practice') {
    const { sites } = practiceSites(db, c.store, c.practice!, c.includeTests, c.deadline)
    practiceSeen?.(sites)
    found = sites.map((s) => ({
      path: s.path, line: s.line, subject: s.in, basis: s.basis, evidence_id: s.evidence_id, key: `${s.path}|${s.in}|${s.site}`,
      verdict: s.coverage === 'covered' ? 'compliant' : s.coverage === 'uncovered' ? 'violating' : 'unknown',
      detail: s.covered_by ? `covered by ${s.covered_by.pattern} at ${s.covered_by.path}:${s.covered_by.line}` : s.reason ?? `no ${rule.practice} cover`,
    }))
  } else if (rule.kind === 'boundary') {
    if (!c.policy?.rules.some((r) => r.name === rule.boundary)) return undefined
    found = checkBoundaries(db, c.policy, { deadline: c.deadline }).violations.filter((v) => v.rule === rule.boundary).map((v) => ({
      path: v.path, line: v.line, subject: `${v.from.name} -> ${v.to.name}`, basis: v.basis, evidence_id: v.evidence_id, key: `${v.from.key}|${v.to.key}|${v.type}`,
      verdict: v.basis === 'inferred' ? 'unknown' : 'violating', detail: `${v.type} ${v.to.name}${v.basis === 'inferred' ? `, ${UNKNOWN}` : ''}`,
    }))
  } else {
    const names = globs(rule.tables!.map((t) => t.toLowerCase()))
    const tables = db.prepare("select s.qualified_name as name, s.name as bare, f.path, s.start_line as line, s.evidence_id from symbol s join file f on f.id = s.file_id where s.kind = 'table' order by f.path, s.start_line, s.qualified_name")
    found = (tables.all() as Array<{ name: string; bare: string; path: string; line: number; evidence_id: string }>)
      .filter((t) => [t.name, t.bare].some((n) => names.some((g) => g.test(n.toLowerCase()))) && (c.includeTests || !isTestPath(t.path)))
      .map((t) => {
        const owned = c.repo.id === c.owner
        return { path: t.path, line: t.line, subject: t.name, basis: 'observed', evidence_id: t.evidence_id, key: `${t.name.toLowerCase()}|${t.path}`, verdict: owned ? 'compliant' : 'violating', detail: owned ? 'declared by its owner' : `declared here; ${rule.owner} owns it` }
      })
  }
  return found.filter((s) => matches(rule.scope?.paths, s.path))
}

const commitOf = (db: Database.Database) => (JSON.parse((db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string }).commit ?? null
const count = (sites: Array<{ verdict: Site['verdict']; new: boolean | null }>) => ({
  compliant: sites.filter((s) => s.verdict === 'compliant').length, violating: sites.filter((s) => s.verdict === 'violating').length,
  unknown: sites.filter((s) => s.verdict === 'unknown').length, new_violations: sites.filter((s) => s.new).length,
})

/** Checks the standards files of a workspace's repositories (of one repository, or of every registered one) against their current snapshots. */
export function checkConformance(dataDir: string, input: Record<string, unknown>): Envelope {
  const { applied, limitations: clampNotes } = applyLimits(input.limits as Limits | undefined)
  const started = Date.now(), deadline = started + applied.timeout_ms, includeTests = input.include_tests === true
  if (input.workspace !== undefined && input.repository_id !== undefined) invalid('give workspace or repository_id, not both')
  const catalog = Catalog.open(dataDir)
  try {
    const repos = input.workspace !== undefined ? catalog.workspace(String(input.workspace)).members.map((id) => catalog.repository(id))
      : input.repository_id !== undefined ? [catalog.resolveRepository(String(input.repository_id))] : catalog.repositories()
    repos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
    const limitations = [...clampNotes,
      'A rule is checked against each repository\'s current snapshot. A site found by name only, or one whose arguments the tier cannot read, is unknown, never violating. A new violation is one the previous published snapshot had no counterpart for, matched by function, relationship or table rather than line, with today\'s standards and definitions; a repository with no previous snapshot reports none as new.',
      'A data-ownership rule counts a table as declared where an entity mapping or a SQL declaration names it; reads are not told from writes. A boundary rule lists its violations only: the relationships that obey it are not counted.']
    const registered = catalog.repositories()
    const known = (name: string) => registered.some((r) => r.id === name || r.name === name)
    // Each file's rules, in the repositories' order, with the repository that holds them.
    const standards: CheckConformanceData['standards'] = []
    const rules: Array<{ rule: Rule; by: string }> = []
    for (const repo of repos) {
      const file = readStandards(repo)
      if (!file) continue
      standards.push({ repository: repo.name, path: STANDARDS, hash: file.hash })
      for (const rule of file.rules) {
        if (rules.some((r) => r.rule.id === rule.id)) invalid(`${repo.name}: ${STANDARDS}: rule ${rule.id} is defined twice`)
        rules.push({ rule, by: repo.name })
      }
    }
    if (!standards.length) limitations.push(`No repository of the answer has ${STANDARDS}.`)
    if (input.rule !== undefined && !rules.some((r) => r.rule.id === input.rule)) throw new ProofmeshError('NOT_FOUND', `no rule with id ${String(input.rule)}; defined: ${rules.map((r) => r.rule.id).join(', ') || 'none'}`)
    const chosen = rules.filter((r) => input.rule === undefined || r.rule.id === input.rule)
    const own = new Map(repos.map((r) => [r.id, repositoryDefinitions(r)]))
    const practices = new Set([...starter(), ...[...own.values()].flat()].map((p) => p.name))
    const owners = new Map<string, string>()
    for (const { rule } of chosen) {
      if (rule.practice && !practices.has(rule.practice)) throw new ProofmeshError('NOT_FOUND', `rule ${rule.id}: no practice named ${rule.practice}; defined: ${[...practices].sort().join(', ')}`)
      if (rule.owner) {
        const owner = registered.find((r) => r.id === rule.owner || r.name === rule.owner)
        if (!owner) invalid(`rule ${rule.id}: owner ${rule.owner} is not a registered repository`)
        owners.set(rule.id, owner.id)
      }
      for (const name of rule.scope?.repositories ?? []) if (!known(name)) limitations.push(`rule ${rule.id} scopes repository ${name}, which is not registered.`)
    }
    const observed = hasObservations(catalog)
    if (chosen.some((r) => r.rule.kind === 'practice')) limitations.push(observed ? 'A practice rule also reports, per repository, what imported runtime call observations say of its sites (configured but never seen to run, unprotected and hot), with the window and call count; traces are sampled, so too little evidence is unknown.' : NO_OBSERVATIONS)
    const wantGaps = input.gaps !== undefined, filter = (input.gaps ?? {}) as GapFilter, everyRow: Gaps['rows'] = [], groups: Gaps['groups'] = []
    if (wantGaps && !chosen.some((r) => r.rule.kind === 'practice')) limitations.push('gaps joins practice rules only; no practice rule is checked, so there are no rows.')
    else if (wantGaps) limitations.push('gaps covers practice rules only. declared is yes where the rule requires the practice at that path and no where its scope leaves the site out; static is the site\'s cover; observed is whether imported call observations reached the site (hot: among the runtime_hot most-called), unknown below runtime_min_calls. A site with no observed calls may still run: traces are sampled.')
    const byRule = new Map<string, Row[]>(chosen.map(({ rule }) => [rule.id, []]))
    for (const repo of repos) {
      const applicable = chosen.map((r) => r.rule).filter((r) => inScope(r, repo))
      if (!applicable.length) continue
      const snapshot = catalog.currentSnapshot(repo.id)
      const base = { repository_id: repo.id, name: repo.name }
      if (!snapshot) {
        limitations.push(`${repo.name} has no published snapshot, so none of its sites are known; index it.`)
        for (const rule of applicable) byRule.get(rule.id)!.push({ ...base, status: 'no_snapshot', snapshot_id: null, commit: null, since: null, totals: { ...count([]), compliant: rule.kind === 'boundary' ? null : 0 }, sites: [], sites_omitted: 0 })
        continue
      }
      const published = catalog.publishedSnapshots(repo.id)
      const prior: SnapshotRow | undefined = published[published.findIndex((s) => s.id === snapshot.id) + 1]
      const db = openSnapshot(catalog, snapshot), previous = prior ? openSnapshot(catalog, prior) : undefined
      try {
        const file = applicable.some((r) => r.kind === 'boundary') ? policyFile(catalog, repo) : undefined
        const policy = file ? parsePolicy(file) : undefined
        const unanalysed = (db.prepare("select count(*) as n from file where disposition = 'failed'").get() as { n: number }).n
        if (unanalysed) limitations.push(`${repo.name}: ${unanalysed} file${unanalysed === 1 ? '' : 's'} could not be analysed, so sites in ${unanalysed === 1 ? 'it are' : 'them are'} unknown.`)
        for (const rule of applicable) {
          const c: Context = { store: new EvidenceStore(dataDir), repo, policy, owner: owners.get(rule.id), includeTests, deadline,
            practice: rule.practice ? own.get(repo.id)!.find((p) => p.name === rule.practice) ?? starter().find((p) => p.name === rule.practice) : undefined }
          let seen: ReturnType<typeof practiceSites>['sites'] = []
          const sites = evaluate(rule, c, db, (s) => { seen = s })
          if (!sites) {
            limitations.push(`${repo.name} defines no boundary rule ${rule.boundary}, so rule ${rule.id} is unknown there.`)
            byRule.get(rule.id)!.push({ ...base, status: 'no_rule', snapshot_id: snapshot.id, commit: commitOf(db), since: null, totals: { ...count([]), compliant: null }, sites: [], sites_omitted: 0 })
            continue
          }
          const per = new Map<string, { calls: number; hot: boolean }>()
          const runtime = observed && rule.kind === 'practice' ? joinRuntime(catalog, repo, db, seen, input, applied.max_rows, wantGaps ? (s, calls, hot) => { per.set(`${s.path}|${s.in}|${s.site}`, { calls, hot }) } : undefined) : undefined
          if (wantGaps && rule.kind === 'practice') {
            const all = gapRows(rule, rules.find((r) => r.rule.id === rule.id)!.by, repo, seen, runtime, per)
            const hit = all.filter((r) => AXES.every((a) => filter[a] === undefined || r[a].verdict === filter[a]) && (filter.hot === undefined || r.observed.hot === filter.hot))
            groups.push({ rule: rule.id, repository_id: repo.id, name: repo.name, sites: all.length, declared: tally(all, 'declared'), static: tally(all, 'static'), observed: tally(all, 'observed'), matched: hit.length, complete: !all.some((r) => r.static.verdict === 'unknown' || r.observed.verdict === 'unknown') })
            everyRow.push(...hit)
          }
          const earlier = previous ? new Set(evaluate(rule, c, previous)?.filter((s) => s.verdict === 'violating').map((s) => s.key)) : undefined
          const listed = sites.map(({ key, ...s }): Site => ({ ...s, new: s.verdict === 'violating' && earlier ? !earlier.has(key) : null }))
          listed.sort((a, b) => RANK[a.verdict] - RANK[b.verdict] || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))
          byRule.get(rule.id)!.push({ ...base, status: 'checked', snapshot_id: snapshot.id, commit: commitOf(db), since: prior && previous ? { snapshot_id: prior.id, commit: commitOf(previous) } : null,
            totals: { ...count(listed), compliant: rule.kind === 'boundary' ? null : count(listed).compliant }, sites: listed.slice(0, applied.max_rows), sites_omitted: Math.max(0, listed.length - applied.max_rows),
            ...(runtime ? { runtime } : {}) })
        }
      } finally { db.close(); previous?.close() }
    }
    const sum = (rows: Array<{ totals: Row['totals'] }>, kind?: Rule['kind']) => ({
      compliant: kind === 'boundary' || rows.some((r) => r.totals.compliant === null) ? null : rows.reduce((n, r) => n + r.totals.compliant!, 0),
      violating: rows.reduce((n, r) => n + r.totals.violating, 0), unknown: rows.reduce((n, r) => n + r.totals.unknown, 0), new_violations: rows.reduce((n, r) => n + r.totals.new_violations, 0),
    })
    const out: RuleRow[] = chosen.map(({ rule, by }) => ({ id: rule.id, title: rule.title ?? null, kind: rule.kind, source: rule.source, defined_in: by, totals: sum(byRule.get(rule.id)!, rule.kind), repositories: byRule.get(rule.id)! }))
    const all = sum(out)
    const stop = new Set<'max_rows' | 'max_bytes'>()
    const data: CheckConformanceData = { standards, totals: { rules: out.length, violating: all.violating, unknown: all.unknown, new_violations: all.new_violations }, rules: out }
    if (wantGaps) {
      const sum3 = (axis: (typeof AXES)[number]) => ({ yes: groups.reduce((n, g) => n + g[axis].yes, 0), no: groups.reduce((n, g) => n + g[axis].no, 0), unknown: groups.reduce((n, g) => n + g[axis].unknown, 0) })
      data.gaps = { filter: { declared: filter.declared ?? null, static: filter.static ?? null, observed: filter.observed ?? null, hot: filter.hot ?? null },
        totals: { sites: groups.reduce((n, g) => n + g.sites, 0), declared: sum3('declared'), static: sum3('static'), observed: sum3('observed'), matched: everyRow.length, complete: groups.every((g) => g.complete) },
        groups, rows: everyRow.slice(0, applied.max_rows), rows_omitted: Math.max(0, everyRow.length - applied.max_rows) }
      if (data.gaps!.rows_omitted) stop.add('max_rows')
    }
    if (out.some((r) => r.repositories.some((x) => x.sites_omitted))) stop.add('max_rows')
    const build = (): Envelope => ({
      schema_version: ENVELOPE_VERSION, query_id: queryId(), tool: 'check_conformance', snapshot: null, freshness: { mode: 'snapshot', status: 'catalog' }, coverage: null, data: data as never, evidence_ids: [],
      unresolved: { count: 0, scope: 'query', sample: [], by_reason: {} },
      completion: { truncated: stop.size > 0, stop_reasons: (['max_rows', 'max_bytes'] as const).filter((s) => stop.has(s)), timed_out: false, next_cursor: null },
      limits: { requested: (input.limits as Limits | undefined) ?? {}, applied },
      limitations: stop.size ? [...limitations, 'Listed sites were cut (violating first) and this tool does not page; totals count every site. Raise the limits, or ask for one repository or rule.'] : limitations,
      ...(input.envelope === 'compact' ? { envelope: 'compact' as const } : {}),
    })
    // The budget is the whole answer's: the compliant sites go first, from the listing with the most.
    const size = (e: Envelope) => Buffer.byteLength(JSON.stringify(e))
    const rows = out.flatMap((r) => r.repositories)
    let answer = build()
    while (size(answer) > applied.max_bytes) {
      const longest = rows.reduce((a, r) => (r.sites.length > a.sites.length ? r : a), rows[0]!)
      const spare = [...rows.flatMap((r) => cuttable(r.runtime)), ...(data.gaps ? [data.gaps.rows] : [])].reduce<unknown[]>((a, l) => (l.length > a.length ? l : a), [])
      if (!longest?.sites.length && !spare.length) break
      if (spare.length > (longest?.sites.length ?? 0)) { spare.pop(); if (spare === data.gaps?.rows) data.gaps.rows_omitted++ } else { longest!.sites.pop(); longest!.sites_omitted++ }
      stop.add('max_bytes')
      answer = build()
    }
    if (size(answer) > applied.max_bytes) throw new ProofmeshError('INVALID_ARGUMENT', `max_bytes ${applied.max_bytes} is too small for a check_conformance answer; its envelope alone takes ${size(answer)} bytes`, { detail: 'max_bytes_too_small', max_bytes: applied.max_bytes, needed: size(answer) })
    return answer
  } finally {
    catalog.close()
  }
}
