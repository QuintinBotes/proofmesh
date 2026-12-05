// find_practice (#584): where a coding practice (a breaker, a retry, a timeout, an idempotency key) is adopted, per repository, from
// the sealed snapshots of a workspace's members. A definition maps the practice to patterns over names the graph holds; each match of
// a site pattern is a site, and a site is covered when a cover pattern matches within its scope. Read-only: definitions are data.
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { parse } from 'yaml'
import { ProofmeshError } from '../core/errors.js'
import type { Envelope, FindPracticeData, Limits } from '../core/generated.js'
import { queryId, sha256 } from '../core/hash.js'
import { applyLimits } from '../core/limits.js'
import { schemasDir } from '../core/paths.js'
import { ENVELOPE_VERSION, validator } from '../core/schemas.js'
import { EvidenceStore } from '../evidence/store.js'
import { Catalog, type RepositoryRow } from '../meshstore/catalog.js'
import { openSnapshot } from '../meshstore/snapshot.js'
import { cuttable, hasObservations, joinRuntime, NO_OBSERVATIONS } from './runtime-practices.js'
import { isTestPath } from './tests.js'

type Kind = 'call' | 'type' | 'symbol' | 'config'
const KINDS: Kind[] = ['call', 'type', 'symbol', 'config']
type Pattern = { name: string; call?: string[]; type?: string[]; symbol?: string[]; config?: string[]; within?: 'call' | 'symbol' | 'file' | 'repository'; basis?: 'inferred'; args?: string }
export type Practice = { name: string; summary?: string; unseen?: string; sites: Pattern[]; covered_by: Pattern[] }
type Row = FindPracticeData['repositories'][number]
type Site = Row['sites'][number]
const WITHIN = { call: 0, symbol: 1, file: 2, repository: 3 }
/** A call's source text is read up to this long for an `args` pattern: a longer call is cut, so a pattern cannot run for long on one site. */
const ARGS_BYTES = 8192
const RANK = { uncovered: 0, unknown: 1, covered: 2 }
/** The version of the detector: its matching rules and the starter definitions. Bump it when either changes what a site or a cover is; summary facts and find_practice answers carry it (#595). */
export const PRACTICE_DETECTOR_VERSION = '3'
const DEFINITIONS = '.proofmesh/practices.yaml'
const UNRESOLVED = 'found by name only: the call did not resolve to a declaration, so it may not be what the pattern means'

function invalid(message: string): never { throw new ProofmeshError('INVALID_ARGUMENT', message) }

function definitions(text: string, source: string): Practice[] {
  let value: unknown
  try { value = parse(text, { maxAliasCount: 0 }) } catch (e) { return invalid(`${source}: ${(e as Error).message}`) }
  const valid = validator('practices/0.1.schema.json')
  if (!valid(value)) invalid(`${source}: ${valid.errors![0]!.instancePath || '(root)'} ${valid.errors![0]!.message}`)
  return (value as { practices: Practice[] }).practices
}

let starters: Practice[] | undefined
export const starter = () => (starters ??= definitions(fs.readFileSync(path.join(schemasDir(), 'practices/starter.yaml'), 'utf8'), 'the starter practices'))

/** A file inside a repository's registered root (it must stay inside, and is at most 1 MiB); none is undefined. */
export function repositoryFile(repo: RepositoryRow, file: string): string | undefined {
  try {
    const real = fs.realpathSync(path.join(repo.root, file))
    if (path.relative(fs.realpathSync(repo.root), real).split(path.sep)[0] === '..') invalid(`${repo.name}: ${file} points outside the registered root`)
    if (fs.statSync(real).size > 1048576) invalid(`${repo.name}: ${file} is over 1 MiB`)
    return fs.readFileSync(real, 'utf8')
  } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined
    throw e
  }
}

/** The repository's own .proofmesh/practices.yaml; none is no practices. */
export function repositoryDefinitions(repo: RepositoryRow): Practice[] {
  const text = repositoryFile(repo, DEFINITIONS)
  return text === undefined ? [] : definitions(text, `${repo.name}: ${DEFINITIONS}`)
}

export const globs = (patterns: string[]) => patterns.map((g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*')}$`))
type Matcher = { pattern: Pattern; by: Array<[Kind, RegExp[]]>; args?: RegExp }
function matcher(pattern: Pattern): Matcher {
  let args: RegExp | undefined
  try { args = pattern.args === undefined ? undefined : new RegExp(pattern.args) } catch (e) { invalid(`${pattern.name}: args is not a regular expression: ${(e as Error).message}`) }
  return { pattern, by: KINDS.filter((k) => pattern[k]).map((k) => [k, globs(pattern[k]!)]), args }
}

type Fact = { source: string; kinds: Kind[]; names: string[]; resolved: boolean; path: string; line: number; evidence_id: string; caller: string; module: boolean; start: number }
type Raw = { hash: string | null; start_byte: number; end_byte: number; type: string; resolution: string; source_id: string; caller: string | null; caller_kind: string | null; start: number | null; x_module: string | null; x_name: string | null; t_qname: string | null; t_name: string | null; callee: string | null; via: string | null; path: string; line: number; evidence_id: string }
const TYPE_USES = new Set(['references', 'inherits', 'implements', 'injects'])

/** The sites of a practice in one snapshot, each with its cover, ordered with the uncovered first. */
export function practiceSites(db: Database.Database, store: EvidenceStore, practice: Practice, includeTests: boolean, deadline = Infinity): { sites: Site[]; unanalysed: number } {
  return practiceSitesOf(db, store, [practice], includeTests, deadline)[0]!
}

/** The sites of several practices from one pass over the snapshot's assertions (#1177): the same answer as one practiceSites call each, without scanning the graph once per practice. */
export function practiceSitesOf(db: Database.Database, store: EvidenceStore, practices: Practice[], includeTests: boolean, deadline = Infinity): Array<{ sites: Site[]; unanalysed: number }> {
  const imports = new Map<string, Set<string>>()
  // Python third-party imports leave no row, so `client.get(...)` names no module: a function that builds `httpx.Client(...)` (a class of a named module) lends that module to its other calls with no module, as a guess.
  const built = new Map<string, Set<string>>()
  for (const r of db.prepare(`select a.source_id as source, json_extract(a.detail, '$.callee') as callee, coalesce(json_extract(a.detail, '$.module'), json_extract(a.detail, '$.package')) as via from assertion a
    where a.type = 'calls' and a.resolution = 'unresolved' and a.source_kind = 'symbol' and json_extract(a.detail, '$.callee') glob '[A-Z]*' and via is not null`).iterate() as Iterable<{ source: string; via: string }>) built.set(r.source, (built.get(r.source) ?? new Set()).add(r.via))
  for (const r of db.prepare(`select f.path, x.module, json_extract(a.detail, '$.package_specifier') as spec from assertion a left join external_symbol x on x.id = a.target_id
    join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where a.type = 'imports'`).iterate() as Iterable<{ path: string; module: string | null; spec: string | null }>) {
    const m = r.module ?? r.spec
    if (m) imports.set(r.path, (imports.get(r.path) ?? new Set()).add(m))
  }
  const per = practices.map((practice) => ({ practice, sites: practice.sites.map(matcher), covers: practice.covered_by.map(matcher), found: [] as Array<{ fact: Fact; site: Matcher }>, hits: [] as Array<{ fact: Fact; cover: Matcher }> }))
  const rows = db.prepare(`select a.type, a.resolution, a.source_id, s.qualified_name as caller, s.kind as caller_kind, s.start_line as start, x.module as x_module, x.name as x_name, t.qualified_name as t_qname, t.name as t_name,
      f.content_hash as hash, e.start_byte, e.end_byte, json_extract(a.detail, '$.callee') as callee, coalesce(json_extract(a.detail, '$.module'), json_extract(a.detail, '$.package')) as via, f.path, min(e.start_line) as line, e.id as evidence_id
    from assertion a left join external_symbol x on x.id = a.target_id and a.resolution = 'resolved_external' left join symbol t on t.id = a.target_id and a.resolution = 'resolved'
      left join symbol s on s.id = a.source_id and a.source_kind = 'symbol'
      join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
    where a.type in ('calls', 'references', 'inherits', 'implements', 'injects', 'reads_config', 'reads_env', 'defines_env') and a.origin <> 'documentation'
    group by a.id order by f.path, line, a.id`)
  const texts = new Map<string, Buffer | undefined>()
  /** The line of the first match of an `args` pattern in the text of a call, or none when the options are not there. */
  const optionLine = (r: Raw, re: RegExp): number | undefined => {
    if (!r.hash) return undefined
    if (!texts.has(r.hash)) texts.set(r.hash, store.read(r.hash))
    const text = texts.get(r.hash)?.subarray(r.start_byte, Math.min(r.end_byte, r.start_byte + ARGS_BYTES)).toString('utf8')
    const at = text === undefined ? undefined : re.exec(text)?.index
    return at === undefined ? undefined : r.line + text!.slice(0, at).split('\n').length - 1
  }
  let scanned = 0
  for (const r of rows.iterate() as Iterable<Raw>) {
    if (scanned++ % 512 === 0 && Date.now() > deadline) throw new ProofmeshError('BUDGET_EXCEEDED', 'find_practice exceeded timeout_ms')
    if (!includeTests && isTestPath(r.path)) continue
    const resolved = r.resolution === 'resolved' || r.resolution === 'resolved_external'
    const internal = r.resolution === 'resolved'
    const kinds: Kind[] = r.type === 'calls' ? ['call'] : TYPE_USES.has(r.type) ? ['type'] : ['config']
    if (internal && r.type !== 'reads_config' && r.type !== 'reads_env' && r.type !== 'defines_env') kinds.push('symbol')
    let names: string[]
    if (r.x_name) names = [r.x_name, `${r.x_module}.${r.x_name}`]
    // A call that bound to a declaration in the repository is that declaration, not a library function of the same bare name: it matches by qualified name (or a symbol pattern).
    else if (r.t_name) names = r.type === 'calls' ? [r.t_qname!] : [r.t_qname!, r.t_name]
    else if (r.callee) names = [r.callee, ...(r.via ? [r.via] : [...(imports.get(r.path) ?? []), ...(built.get(r.source_id) ?? [])]).map((m) => `${m}.${r.callee}`)]
    else continue
    // A decorator is attributed to the module by some adapters: it covers the function declared within three lines below it, as a guess.
    const fact: Fact = { source: r.source_id, kinds, names, resolved, path: r.path, line: r.line, evidence_id: r.evidence_id, caller: r.caller ?? r.path, module: r.caller_kind === 'module', start: r.start ?? 0 }
    const hit = (m: Matcher) => m.by.some(([k, re]) => kinds.includes(k) && names.some((n) => re.some((x) => x.test(n))))
    for (const q of per) {
      const site = q.sites.find(hit)
      if (site) q.found.push({ fact, site })
      for (const cover of q.covers.filter(hit)) {
        const line = cover.args ? optionLine(r, cover.args) : fact.line
        if (line !== undefined) q.hits.push({ fact: { ...fact, line }, cover })
      }
    }
  }
  const unanalysed = (db.prepare("select count(*) as n from file where disposition = 'failed'").get() as { n: number }).n
  return per.map(({ practice, found, hits }) => {
    const bySource = new Map<string, typeof hits>(), byCall = new Map<string, typeof hits>(), byPath = new Map<string, typeof hits>(), repository: typeof hits = []
    const add = (m: Map<string, typeof hits>, k: string, h: (typeof hits)[number]) => m.set(k, [...(m.get(k) ?? []), h])
    for (const h of hits) {
      const within = h.cover.pattern.within ?? 'symbol'
      if (within === 'call') add(byCall, h.fact.evidence_id, h)
      if (within === 'symbol') add(bySource, h.fact.source, h)
      if (within === 'file' || (within === 'symbol' && h.fact.module)) add(byPath, h.fact.path, h)
      if (within === 'repository') repository.push(h)
    }
    const out: Site[] = found.map(({ fact, site }) => {
      const siteBasis = fact.resolved ? 'observed' : 'inferred'
      type Candidate = { h: (typeof hits)[number]; within: keyof typeof WITHIN; basis: 'observed' | 'inferred' }
      const candidates: Candidate[] = []
      const consider = (h: (typeof hits)[number], within: keyof typeof WITHIN, guessed = false) =>
        candidates.push({ h, within, basis: !h.fact.resolved || guessed || h.cover.pattern.basis === 'inferred' ? 'inferred' : 'observed' })
      for (const h of byCall.get(fact.evidence_id) ?? []) consider(h, 'call')
      for (const h of bySource.get(fact.source) ?? []) consider(h, 'symbol')
      for (const h of byPath.get(fact.path) ?? []) {
        if (h.cover.pattern.within === 'file') consider(h, 'file')
        else if (h.fact.module && !fact.module && h.fact.line < fact.start && fact.start - h.fact.line <= 3) consider(h, 'symbol', true)
      }
      for (const h of repository) consider(h, 'repository')
      candidates.sort((a, b) => (a.basis === b.basis ? 0 : a.basis === 'observed' ? -1 : 1) || WITHIN[a.within] - WITHIN[b.within] || (a.h.fact.path < b.h.fact.path ? -1 : a.h.fact.path > b.h.fact.path ? 1 : a.h.fact.line - b.h.fact.line))
      const base = { path: fact.path, line: fact.line, in: fact.caller, site: site.pattern.name, evidence_id: fact.evidence_id }
      const best = candidates[0]
      if (best) return { ...base, coverage: 'covered', basis: siteBasis === 'inferred' || best.basis === 'inferred' ? 'inferred' : 'observed', covered_by: { pattern: best.h.cover.pattern.name, within: best.within, basis: best.basis, path: best.h.fact.path, line: best.h.fact.line, evidence_id: best.h.fact.evidence_id } }
      if (siteBasis === 'inferred') return { ...base, coverage: 'unknown', basis: 'inferred', reason: UNRESOLVED }
      return practice.unseen ? { ...base, coverage: 'unknown', basis: 'observed', reason: practice.unseen } : { ...base, coverage: 'uncovered', basis: 'observed' }
    })
    out.sort((a, b) => RANK[a.coverage] - RANK[b.coverage] || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))
    return { sites: out, unanalysed }
  })
}

const count = (sites: Site[], coverage: Site['coverage']) => sites.filter((s) => s.coverage === coverage).length
const totalsOf = (sites: Site[]) => ({ sites: sites.length, covered: count(sites, 'covered'), uncovered: count(sites, 'uncovered'), unknown: count(sites, 'unknown'), covered_inferred: sites.filter((s) => s.coverage === 'covered' && s.basis === 'inferred').length })

/** Answers from the current snapshot of each repository of a workspace, of one repository, or of every registered repository. */
export function findPractice(dataDir: string, input: Record<string, unknown>): Envelope {
  const { applied, limitations: clampNotes } = applyLimits(input.limits as Limits | undefined)
  const started = Date.now(), name = String(input.practice)
  if (input.workspace !== undefined && input.repository_id !== undefined) invalid('give workspace or repository_id, not both')
  const catalog = Catalog.open(dataDir)
  try {
    const repos = input.workspace !== undefined ? catalog.workspace(String(input.workspace)).members.map((id) => catalog.repository(id))
      : input.repository_id !== undefined ? [catalog.resolveRepository(String(input.repository_id))] : catalog.repositories()
    repos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
    const own = new Map(repos.map((r) => [r.id, repositoryDefinitions(r)]))
    const known = [...new Set([...starter(), ...[...own.values()].flat()].map((p) => p.name))].sort()
    if (!known.includes(name)) throw new ProofmeshError('NOT_FOUND', `no practice named ${name}; defined: ${known.join(', ')}`)
    const limitations = [...clampNotes,
      'A site and its cover are read from resolved calls, type uses and configuration reads. A call that did not resolve is matched by its name and the modules its file imports: it is inferred, and an inferred site with no cover is unknown, not uncovered. Options a pattern reads (a `timeout`, a transport `retries`) are matched in the text of the call that gives them; other arguments and headers are not read.']
    const store = new EvidenceStore(dataDir), observed = hasObservations(catalog)
    if (!observed) limitations.push(NO_OBSERVATIONS)
    const rows: Row[] = repos.map((repo) => {
      const practice = own.get(repo.id)!.find((p) => p.name === name), fromRepo = !!practice, def = practice ?? starter().find((p) => p.name === name)!
      const snapshot = catalog.currentSnapshot(repo.id)
      const base = { repository_id: repo.id, name: repo.name, definition: { source: fromRepo ? 'repository' as const : 'starter' as const, hash: sha256(JSON.stringify(def)), detector_version: PRACTICE_DETECTOR_VERSION } }
      if (!snapshot) return { ...base, status: 'no_snapshot', snapshot_id: null, commit: null, unanalysed_files: 0, totals: totalsOf([]), sites: [], sites_omitted: 0 }
      const db = openSnapshot(catalog, snapshot)
      try {
        const { sites, unanalysed } = practiceSites(db, store, def, input.include_tests === true, started + applied.timeout_ms)
        const commit = (JSON.parse((db.prepare("select value from meta where key = 'git'").get() as { value: string } | undefined)?.value ?? '{}') as { commit?: string }).commit ?? null
        if (unanalysed) limitations.push(`${repo.name}: ${unanalysed} file${unanalysed === 1 ? '' : 's'} could not be analysed, so sites in ${unanalysed === 1 ? 'it are' : 'them are'} unknown.`)
        return { ...base, status: 'checked', snapshot_id: snapshot.id, commit, unanalysed_files: unanalysed, totals: totalsOf(sites), sites: sites.slice(0, applied.max_rows), sites_omitted: Math.max(0, sites.length - applied.max_rows),
          ...(observed ? { runtime: joinRuntime(catalog, repo, db, sites, input, applied.max_rows) } : {}) }
      } finally { db.close() }
    })
    const totals = { sites: 0, covered: 0, uncovered: 0, unknown: 0, covered_inferred: 0 }
    for (const r of rows) for (const k of Object.keys(totals) as Array<keyof typeof totals>) totals[k] += r.totals[k]
    const data: FindPracticeData = { practice: name, summary: ([...own.values()].flat().find((p) => p.name === name) ?? starter().find((p) => p.name === name))?.summary ?? null, totals, repositories: rows }
    const stop = new Set<'max_rows' | 'max_bytes'>()
    if (rows.some((r) => r.sites_omitted)) stop.add('max_rows')
    for (const r of rows) if (r.status === 'no_snapshot') limitations.push(`${r.name} has no published snapshot, so none of its sites are known; index it.`)
    const build = (): Envelope => ({
      schema_version: ENVELOPE_VERSION, query_id: queryId(), tool: 'find_practice', snapshot: null, freshness: { mode: 'snapshot', status: 'catalog' }, coverage: null, data: data as never, evidence_ids: [],
      unresolved: { count: 0, scope: 'query', sample: [], by_reason: {} },
      completion: { truncated: stop.size > 0, stop_reasons: (['max_rows', 'max_bytes'] as const).filter((s) => stop.has(s)), timed_out: false, next_cursor: null },
      limits: { requested: (input.limits as Limits | undefined) ?? {}, applied },
      limitations: stop.size ? [...limitations, 'Listed sites were cut (uncovered first) and this tool does not page; totals count every site. Raise the limits, or ask for one repository.'] : limitations,
      ...(input.envelope === 'compact' ? { envelope: 'compact' as const } : {}),
    })
    // The budget is the whole answer's: the covered sites go first, from the repository listing the most.
    const size = (e: Envelope) => Buffer.byteLength(JSON.stringify(e))
    let out = build()
    while (size(out) > applied.max_bytes) {
      const longest = rows.reduce((a, r) => (r.sites.length > a.sites.length ? r : a), rows[0]!)
      const spare = rows.flatMap((r) => cuttable(r.runtime)).reduce<unknown[]>((a, l) => (l.length > a.length ? l : a), [])
      if (!longest?.sites.length && !spare.length) break
      if (spare.length > (longest?.sites.length ?? 0)) spare.pop(); else { longest!.sites.pop(); longest!.sites_omitted++ }
      stop.add('max_bytes')
      out = build()
    }
    if (size(out) > applied.max_bytes) throw new ProofmeshError('INVALID_ARGUMENT', `max_bytes ${applied.max_bytes} is too small for a find_practice answer; its envelope alone takes ${size(out)} bytes`, { detail: 'max_bytes_too_small', max_bytes: applied.max_bytes, needed: size(out) })
    return out
  } finally {
    catalog.close()
  }
}
