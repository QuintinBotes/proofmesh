import type Database from 'better-sqlite3'
import { isScoped, type Scope } from '../indexer/scope.js'
import type { Envelope } from '../core/generated.js'
import { excludeGeneratedSql } from './generated-policy.js'

export const CAPS = ['text', 'syntax', 'symbols', 'imports', 'references', 'resolved_calls', 'framework'] as const
export const UNRESOLVED_REASONS = new Set(['dynamic_element_access', 'untyped_receiver', 'unknown_name', 'chained_callee', 'import_unresolved', 'dynamic_specifier', 'not_indexed', 'dependency_missing', 'configuration_error', 'outside_capability', 'dynamic_name'])

/** Snapshot-wide facts every envelope reports. A sealed snapshot never changes, so they are computed once. */
export type SnapshotSummary = {
  files_discovered: number
  dispositions: NonNullable<Envelope['coverage']>['dispositions']
  capabilities: NonNullable<Envelope['coverage']>['capabilities']
  unresolved: { count: number; sample: Envelope['unresolved']['sample']; by_reason: Record<string, number> }
  /** Unresolved calls have unknown targets, so every one of them could reach any symbol. */
  unresolved_calls: { count: number; by_reason: Record<string, number>; dependency_missing_by_package: Record<string, number> }
  /** External inputs the adapters needed but could not find, such as packages missing from the NuGet cache (A2). */
  missing_inputs: string[]
  call_sites: number
  /** Indexed files whose symbols an adapter read only in part (C# code under a conditional directive no define enables), sorted by path; `paths` is the first few (FR9140). */
  partial_symbols: { count: number; paths: string[] }
  hubs: Array<{ id: string; kind: string; name: string; qualified_name: string; path: string; inbound: number }>
}

/** The most-referenced symbols; generated files are left out unless asked for (FR298). */
export function hubsOf(db: Database.Database, includeGenerated: boolean): SnapshotSummary['hubs'] {
  // The inbound count is taken per target before the symbol and file joins, so each of the few thousand targets is looked up once and not each of the tens of thousands of edges (#625).
  return db.prepare(`select e.dst as id, s.kind, s.name, s.qualified_name, f.path, e.inbound from
    (select dst, count(*) as inbound from edge where resolution = 'resolved' and type <> 'mentions' group by dst) e
    join symbol s on s.id = e.dst join file f on f.id = s.file_id${includeGenerated ? '' : ` where ${excludeGeneratedSql()}`}
    order by e.inbound desc, s.qualified_name, f.path, s.start_byte, e.dst limit 12`).all() as SnapshotSummary['hubs']
}

/**
 * The hubs a patch leaves (FR11701): the copy's hubs (`was`) and the symbols the patch may have ranked differently (`ids`: the targets of the
 * edges it changed and the symbols it changed, in files whose generated flag it did not change), ranked as hubsOf ranks. A hub of the copy
 * keeps its count changed by what the edges the patch changed add to it (`added`, by target); the others are counted by their own edges.
 * Any other symbol keeps its count and its place behind every hub of the copy, so the hubs are among these while each hub of the copy keeps
 * its name, path and place in its file and loses no inbound edge. Undefined, for a whole count, when one does not.
 */
export function patchHubs(db: Database.Database, base: Database.Database, was: SnapshotSummary['hubs'], ids: string[], added: Map<string, number>): SnapshotSummary['hubs'] | undefined {
  type Hub = SnapshotSummary['hubs'][number] & { start_byte: number }
  const hubs = new Map(was.map((h) => [h.id, h]))
  const counts: Array<[string, number]> = [...hubs.values()].map((h) => [h.id, h.inbound + (added.get(h.id) ?? 0)])
  const others = [...new Set(ids)].filter((id) => !hubs.has(id))
  counts.push(...db.prepare("select edge.dst, count(*) from json_each(?) j cross join edge on edge.dst = j.value where edge.resolution = 'resolved' and edge.type <> 'mentions' group by edge.dst").raw().all(JSON.stringify(others)) as Array<[string, number]>)
  const now = db.prepare(`select s.id, s.kind, s.name, s.qualified_name, f.path, j.value ->> '$[1]' as inbound, s.start_byte from json_each(?) j cross join symbol s on s.id = j.value ->> '$[0]'
    join file f on f.id = s.file_id where inbound > 0 and ${excludeGeneratedSql()} order by inbound desc, s.qualified_name, f.path, s.start_byte, s.id`).all(JSON.stringify(counts)) as Hub[]
  const before = new Map((base.prepare('select s.id, s.qualified_name, f.path, s.start_byte from json_each(?) j cross join symbol s on s.id = j.value join file f on f.id = s.file_id').all(JSON.stringify([...hubs.keys()])) as Hub[]).map((h) => [h.id, h]))
  const after = new Map(now.map((h) => [h.id, h]))
  if ([...hubs.values()].some((h) => { const a = after.get(h.id), b = before.get(h.id); return !a || !b || a.inbound < h.inbound || a.qualified_name !== b.qualified_name || a.path !== b.path || a.start_byte !== b.start_byte })) return undefined
  return now.slice(0, 12).map(({ start_byte: _, ...h }) => h)
}

/** How many unresolved assertions there are by reason, by whether they are calls, and by the packages a missing dependency names. */
export type UnresolvedRow = { reason: string; call: number; p: string | null; n: number }
/** The unresolved assertions counted, all of them or (`ids`) those of the ids. */
export function unresolvedCounts(db: Database.Database, ids?: string[]): UnresolvedRow[] {
  return db.prepare(`select a.reason, a.type = 'calls' as call, case when a.reason = 'dependency_missing' then coalesce(json_extract(a.detail, '$.packages'), '(unnamed)') end as p, count(*) as n
    from ${ids ? 'json_each(@ids) j cross join assertion a on a.id = j.value' : 'assertion a'} where a.resolution = 'unresolved' group by a.reason, call, p`).all(ids ? { ids: JSON.stringify(ids) } : {}) as UnresolvedRow[]
}
/**
 * The counts a patch leaves (FR11563): those of the snapshot it copied, less those of the assertions it rewrote or removed as the copy held them
 * (`gone`), plus theirs now (`added`). Undefined when a count would fall below zero, which only counts that do not belong to the copy can give.
 */
export function patchUnresolved(was: UnresolvedRow[], gone: UnresolvedRow[], added: UnresolvedRow[]): UnresolvedRow[] | undefined {
  const key = (r: UnresolvedRow) => JSON.stringify([r.reason, r.call, r.p])
  const rows = new Map(was.map((r) => [key(r), { ...r }]))
  for (const [list, sign] of [[gone, -1], [added, 1]] as const) for (const r of list) { const at = rows.get(key(r)) ?? rows.set(key(r), { ...r, n: 0 }).get(key(r))!; at.n += sign * r.n }
  if ([...rows.values()].some((r) => r.n < 0)) return undefined
  return [...rows.values()].filter((r) => r.n > 0)
}

/**
 * The first unresolved assertions by site (the path and byte of each one's first evidence), the line that evidence starts on, and the
 * id after them. The calls are read in that order from their partial index and the few other kinds sorted, rather than every unresolved
 * assertion joined to its evidence and sorted: seconds on a large snapshot, every index (FR11562). A snapshot from before the site
 * columns reads them the old way.
 */
function unresolvedSample(db: Database.Database): SnapshotSummary['unresolved']['sample'] {
  if (!db.prepare("select 1 from sqlite_master where type = 'index' and name = 'assertion_unresolved_by_site'").get()) {
    return db.prepare(`select a.id as assertion_id, a.reason, f.path as file, e.start_line as line from assertion a
      join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id
      where a.resolution = 'unresolved' group by a.id order by f.path, e.start_byte limit 20`).all() as SnapshotSummary['unresolved']['sample']
  }
  // An assertion without evidence has an empty site and was never sampled.
  const first = db.prepare(`select id, reason, site_path, site_byte from (
      select * from (select id, reason, site_path, site_byte from assertion indexed by assertion_unresolved_by_site where type = 'calls' and resolution = 'unresolved' and site_path > '' order by site_path, site_byte, id limit 20)
      union all select * from (select id, reason, site_path, site_byte from assertion where resolution = 'unresolved' and type <> 'calls' and site_path > '' order by site_path, site_byte, id limit 20))
    order by site_path, site_byte, id limit 20`).all() as Array<{ id: string; reason: string; site_path: string; site_byte: number }>
  return withLines(db, first)
}

type Sample = SnapshotSummary['unresolved']['sample']

/**
 * The sample after a patch that wrote or removed the assertions `changed` (#625): the first 20 by site of the copy's sample and of those of `changed`
 * that are unresolved now. That is the whole snapshot's first 20 while every assertion of the copy's sample is one the patch left alone, as no other
 * can rank before them; otherwise undefined, and the sample is read whole.
 */
export function patchSample(db: Database.Database, was: Sample | undefined, changed: string[]): Sample | undefined {
  const touched = new Set(changed)
  if (!was || was.some((s) => touched.has(s.assertion_id))) return undefined
  const row = db.prepare("select id, reason, site_path, site_byte from assertion where id = ? and resolution = 'unresolved' and site_path > ''")
  const rows = [...new Set([...was.map((s) => s.assertion_id), ...changed])].flatMap((id) => (row.all(id) as Array<{ id: string; reason: string; site_path: string; site_byte: number }>))
  // Ordered as SQLite orders text, by its UTF-8 bytes.
  const text = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
  rows.sort((a, b) => text(a.site_path, b.site_path) || a.site_byte - b.site_byte || text(a.id, b.id))
  return withLines(db, rows.slice(0, 20))
}

function withLines(db: Database.Database, first: Array<{ id: string; reason: string; site_path: string; site_byte: number }>): Sample {
  const line = db.prepare('select e.start_line from assertion_evidence ae join evidence e on e.id = ae.evidence_id join file f on f.id = e.file_id where ae.assertion_id = ? and f.path = ? and e.start_byte = ? limit 1').pluck()
  return first.map((a) => ({ assertion_id: a.id, reason: a.reason, file: a.site_path, line: line.get(a.id, a.site_path, a.site_byte) as number })) as Sample
}

export function computeSummary(db: Database.Database, unresolvedRows: UnresolvedRow[] = unresolvedCounts(db), patchedSample?: Sample, patched?: { hubs?: SnapshotSummary['hubs']; call_sites?: number }): SnapshotSummary {
  const files = db.prepare('select path, language, disposition, capabilities from file').all() as Array<{ path: string; language: string | null; disposition: string; capabilities: string }>
  const dispositions = { indexed: 0, excluded_by_rule: 0, unsupported: 0, failed: 0, pending: 0 }
  for (const f of files) dispositions[f.disposition as keyof typeof dispositions]++
  const indexedCaps = files.filter((f) => f.disposition === 'indexed').map((f) => JSON.parse(f.capabilities) as Record<string, string>)
  const capabilities = Object.fromEntries(CAPS.map((k) => {
    const values = indexedCaps.map((c) => c[k]).filter((v): v is string => !!v)
    if (!values.length || values.every((v) => v === 'unsupported')) return [k, 'unsupported']
    if (values.every((v) => v === 'complete' || v === 'unsupported')) return [k, values.includes('complete') ? 'complete' : 'unsupported']
    if (values.every((v) => v === 'failed')) return [k, 'failed']
    return [k, 'partial']
  })) as SnapshotSummary['capabilities']
  // One pass over the unresolved assertions gives the three counts below, each by reason: all of them, the calls among them, and the packages a missing dependency names.
  const tally = (rows: Array<{ reason: string; n: number }>) => Object.fromEntries([...rows.reduce((m, r) => m.set(r.reason, (m.get(r.reason) ?? 0) + r.n), new Map<string, number>())].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))
  const by_reason = tally(unresolvedRows)
  const sample = patchedSample ?? unresolvedSample(db)
  const hubs = patched?.hubs ?? hubsOf(db, false)
  // Only C# and Razor have conditional regions that go unread; another language's partial file is not blamed on #if (#954).
  const partialPaths = files.filter((f) => f.disposition === 'indexed' && (f.language === 'csharp' || f.language === 'razor') && (JSON.parse(f.capabilities) as Record<string, string>).symbols === 'partial').map((f) => f.path).sort()
  const partialSymbols = { count: partialPaths.length, paths: partialPaths.slice(0, 5) }
  const calls = tally(unresolvedRows.filter((r) => r.call))
  // Which missing packages the dependency_missing sites are blamed on, from the detail the adapter attached.
  // A site names every package its project lacks; it counts once under each, so the counts say what restoring one package could fix.
  const perPackage = new Map<string, number>()
  for (const r of unresolvedRows) if (r.p !== null)
    for (const pkg of r.p.split(', ').filter((x) => x && !x.startsWith('…'))) perPackage.set(pkg, (perPackage.get(pkg) ?? 0) + r.n)
  const byPackage = Object.fromEntries([...perPackage].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 20))
  const total = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0)
  const adapters = JSON.parse((db.prepare("select value from meta where key = 'adapters'").get() as { value: string } | undefined)?.value ?? '[]') as Array<{ external_inputs?: string[] }>
  const missing_inputs = adapters.flatMap((a) => (a.external_inputs ?? []).filter((i) => i.endsWith(' missing'))).sort()
  return { files_discovered: files.length, dispositions, capabilities, unresolved: { count: total(by_reason), sample, by_reason }, unresolved_calls: { count: total(calls), by_reason: calls, dependency_missing_by_package: byPackage }, missing_inputs, call_sites: patched?.call_sites ?? (db.prepare("select count(*) as n from assertion where type = 'calls'").get() as { n: number }).n, hubs, partial_symbols: partialSymbols }
}

const memo = new Map<string, SnapshotSummary>()
/** A cached summary is shared by every answer of the snapshot: freezing it makes a mutation throw instead of changing later answers (FR367). */
const deepFreeze = <T>(o: T): T => { if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze) } return o }

/** The summary stored in the snapshot at index time; snapshots published before it existed compute it once per process. */
/** The `partial:` limitation of a snapshot published with files missing, none for a complete one (FR343, FR348). */
export function partialLimitations(db: Database.Database, id: string): string[] {
  const row = db.prepare("select value from meta where key = 'partial'").get() as { value: string } | undefined
  if (!row) return []
  const p = JSON.parse(row.value) as { adapters: string[]; missing: number; files: number }
  return [`partial: adapter ${p.adapters.join(', ')} failed, ${p.missing} of ${p.files} files are missing from snapshot ${id} (failed with adapter_died); answers leave them out. Index again to complete the snapshot.`]
}

/** The scope a snapshot was indexed under (#886), from the analysis configuration it recorded; none for an unscoped snapshot. */
export function snapshotScope(db: Database.Database): Scope | undefined {
  const row = db.prepare("select value from meta where key = 'analysis_config'").get() as { value: string } | undefined
  const scope = row ? (JSON.parse(row.value) as { scope?: Scope }).scope : undefined
  return isScoped(scope) ? scope : undefined
}

export function snapshotSummary(db: Database.Database, snapshotId: string): SnapshotSummary {
  const hit = memo.get(snapshotId)
  if (hit) return hit
  const stored = db.prepare("select value from meta where key = 'summary'").get() as { value: string } | undefined
  const parsed = stored ? (JSON.parse(stored.value) as SnapshotSummary) : undefined
  const summary = parsed?.unresolved_calls && parsed.missing_inputs && parsed.call_sites !== undefined && parsed.partial_symbols ? parsed : computeSummary(db)
  memo.set(snapshotId, deepFreeze(summary))
  return summary
}
