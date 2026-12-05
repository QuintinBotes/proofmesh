import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { SqliteEdges, trace } from '../meshstore/traversal.js'
import { resolveRef } from './notes.js'
import { findUnused } from './structure.js'
import { isTestPath } from './tests.js'

/** A structured proposition about the graph; the claim's prose statement is kept but never checked (FR033). */
export type Proposition =
  | { type: 'relationship'; source: string; relationship: string; target: string }
  | { type: 'path'; source: string; target: string; relationships?: string[]; max_depth?: number }
  | { type: 'no_path'; source: string; target: string; relationships?: string[]; max_depth?: number }
  /** Nothing uses the target: the claim find_unused answers for one symbol, so "X is unused" has a form (#782). */
  | { type: 'unused'; target: string }

export type Outcome = 'pass' | 'fail' | 'not_run' | 'unsupported' | 'inconclusive' | 'unavailable'
export type Layer = { name: 'scope' | 'resolution' | 'semantic' | 'integrity' | 'replay' | 'independent' | 'execution'; outcome: Outcome; detail: string }
export type Verdict = 'supported' | 'refuted' | 'inconclusive' | 'invalid'

const resolve = (db: Database.Database, ref: string) => (ref.startsWith('sym_') ? ((db.prepare('select id from symbol where id = ?').get(ref) as { id: string } | undefined)?.id ?? null) : resolveRef(db, ref))

/**
 * Checks a proposition layer by layer and aggregates a scoped verdict by a fixed policy: a subject outside the snapshot makes it
 * inconclusive; evidence that fails its integrity check makes the claim invalid whatever the graph says; otherwise the semantic layer decides.
 */
export function verify(db: Database.Database, store: EvidenceStore, p: Proposition, limits: { maxDepth: number; maxRows: number; deadline: number }, scope: { snapshot: string; current: string | null }): { layers: Layer[]; verdict: Verdict; dependencies: { assertions: string[]; evidence: string[] }; limitations: string[] } {
  const limitations = ['The statement text is not checked; only the structured proposition is.']
  // IDs name one node of one snapshot (A16): an external symbol, or a symbol ID of another snapshot or repository, is outside this one.
  const refs = p.type === 'unused' ? [p.target] : [p.source, p.target]
  const outside = refs.filter((ref) => ref.startsWith('ext_') || (ref.startsWith('sym_') && !db.prepare('select 1 from symbol where id = ?').get(ref)))
  if (outside.length) {
    const layers: Layer[] = [{ name: 'scope', outcome: 'fail', detail: `Outside snapshot ${scope.snapshot}: ${outside.join(', ')}` }]
    return finish(layers, 'inconclusive', { assertions: [], evidence: [] }, [...limitations, 'A claim is checked within one repository snapshot. An external symbol, or a symbol ID of another snapshot, is outside it; name a symbol as kind:qualified_name to check it in another snapshot.'])
  }
  const superseded = scope.current !== scope.snapshot
  const layers: Layer[] = [{ name: 'scope', outcome: 'pass', detail: superseded ? `Checked against snapshot ${scope.snapshot}, which is not the repository's current snapshot.` : `Checked against snapshot ${scope.snapshot}, the repository's current snapshot.` }]
  if (superseded) limitations.push(`Snapshot ${scope.snapshot} is not the repository's current snapshot${scope.current ? ` (${scope.current} is)` : ''}: the verdict holds for that snapshot, not for the code as it is now.`)
  const source = p.type === 'unused' ? null : resolve(db, p.source), target = resolve(db, p.target)
  const missing = refs.filter((ref) => !resolve(db, ref))
  if (missing.length) {
    layers.push({ name: 'resolution', outcome: 'fail', detail: `Not in this snapshot: ${missing.join(', ')}` })
    return finish(layers, 'inconclusive', { assertions: [], evidence: [] }, [...limitations, 'A referenced symbol does not exist in this snapshot.'])
  }
  layers.push({ name: 'resolution', outcome: 'pass', detail: 'Every reference resolves to a symbol.' })
  let semantic: Outcome, detail: string, assertions: string[] = []
  if (p.type === 'unused') {
    const u = unusedClaim(db, store, target!, limits.maxRows)
    ;[semantic, detail, assertions] = [u.outcome, u.detail, u.assertions]
    limitations.push(...u.limitations)
  } else if (p.type === 'relationship') {
    // A class's calls and references are its members' (#1071): a claim phrased at class level rolls up the members of a source and of a target.
    const rolls = ROLLUP_TYPES.has(p.relationship)
    const from = rolls ? withMembers(db, source!) : [source!], to = rolls ? withMembers(db, target!) : [target!]
    const ins = (ids: string[]) => ids.map(() => '?').join(',')
    const rows = db.prepare(`select id from assertion where source_id in (${ins(from)}) and type = ? and target_id in (${ins(to)}) and resolution = 'resolved' order by id`).all(...from, p.relationship, ...to) as Array<{ id: string }>
    const open = (db.prepare(`select count(*) as n from assertion where source_id in (${ins(from)}) and type = ? and resolution in ('unresolved', 'candidate', 'ambiguous')`).get(...from, p.relationship) as { n: number }).n
    // A call to the interface or base member a target implements or overrides may dispatch to the target.
    const viaBase = rolls && !rows.length ? (db.prepare(`select count(*) as n from assertion c join assertion b on b.source_id in (${ins(to)}) and b.type in ('implements', 'overrides') and b.resolution = 'resolved' and b.target_id = c.target_id where c.source_id in (${ins(from)}) and c.type = ? and c.resolution = 'resolved'`).get(...to, ...from, p.relationship) as { n: number }).n : 0
    if (rolls && (from.length > 1 || to.length > 1)) limitations.push('A class or interface subject was checked through its members: a member of the source making the relationship, or one of the target\'s members receiving it, supports the claim.')
    assertions = rows.map((r) => r.id)
    ;[semantic, detail] = rows.length ? ['pass', `${rows.length} resolved ${p.relationship} assertion(s).`]
      : viaBase ? ['inconclusive', `No resolved ${p.relationship} assertion to the target itself, but ${viaBase} to a member it implements or overrides, which may dispatch to it.`]
      : open ? ['inconclusive', `No resolved ${p.relationship} assertion, but ${open} unresolved site(s) of the source could be it.`]
      : ['fail', `No ${p.relationship} assertion from the source to the target, and none unresolved.`]
  } else {
    const t = trace(new SqliteEdges(db), { source: source!, target: target!, types: p.relationships ?? ['calls'], resolutions: ['resolved'], maxDepth: Math.min(p.max_depth ?? limits.maxDepth, 12), maxRows: limits.maxRows, deadline: limits.deadline })
    const open = t.expanded.length ? (db.prepare(`select count(*) as n from assertion where source_id in (${t.expanded.map(() => '?').join(',')}) and type in (${(p.relationships ?? ['calls']).map(() => '?').join(',')}) and resolution in ('unresolved', 'candidate', 'ambiguous')`).get(...t.expanded, ...(p.relationships ?? ['calls'])) as { n: number }).n : 0
    const found = t.paths.length > 0, exhaustive = !found && !t.stopped_by && open === 0
    if ((p.relationships ?? ['calls']).some((x) => x === 'implements' || x === 'overrides')) limitations.push('implements and overrides hops run both ways: a call to an interface or virtual member may dispatch to any implementation.')
    else limitations.push('Paths were followed along calls only; name implements and overrides among the relationships to reach implementations through interfaces and virtual members.')
    assertions = found ? t.paths[0]!.assertions : []
    if (p.type === 'path') [semantic, detail] = found ? ['pass', `A path of ${t.paths[0]!.assertions.length} step(s).`] : exhaustive ? ['fail', 'No path exists within the declared relationship types.'] : ['inconclusive', t.stopped_by ? `No path within the ${t.stopped_by} limit.` : `No resolved path; ${open} unresolved site(s) in reach could lead there.`]
    else [semantic, detail] = found ? ['fail', `A path of ${t.paths[0]!.assertions.length} step(s) exists.`] : exhaustive ? ['pass', 'The search exhausted the resolved graph with no unresolved site in reach.'] : ['inconclusive', t.stopped_by ? `The search stopped at the ${t.stopped_by} limit.` : `${open} unresolved site(s) in reach could lead to the target.`]
    if (p.type === 'no_path') limitations.push('An absence holds only for the declared relationship types and resolutions, and only for code the adapters analysed.')
  }
  layers.push({ name: 'semantic', outcome: semantic, detail })
  const evidence = assertions.length ? (db.prepare(`select evidence_id from assertion_evidence where assertion_id in (${assertions.map(() => '?').join(',')}) order by evidence_id`).all(...assertions) as Array<{ evidence_id: string }>).map((r) => r.evidence_id) : []
  const bad: string[] = [], unavailable: string[] = []
  for (const id of evidence) {
    const e = db.prepare('select object_hash, start_byte, end_byte from evidence where id = ?').get(id) as { object_hash: string; start_byte: number; end_byte: number }
    const v = store.verify(e.object_hash)
    if (v.integrity.status === 'failed') bad.push(id)
    else if (v.integrity.status === 'unavailable' || (v.content && v.content.length < e.end_byte)) unavailable.push(id)
  }
  layers.push({ name: 'integrity', outcome: !evidence.length ? 'not_run' : bad.length ? 'fail' : unavailable.length ? 'unavailable' : 'pass', detail: !evidence.length ? 'The verdict rests on no evidence record.' : bad.length ? `${bad.length} evidence object(s) do not match their recorded hash.` : unavailable.length ? `${unavailable.length} evidence object(s) are missing.` : `${evidence.length} evidence record(s) match their hashes.` })
  layers.push({ name: 'replay', outcome: 'unsupported', detail: 'Adapters do not replay extraction in this version.' })
  layers.push({ name: 'independent', outcome: 'not_run', detail: 'No independent corroboration is configured.' })
  layers.push({ name: 'execution', outcome: 'not_run', detail: 'Approved execution is not available in this version.' })
  const verdict: Verdict = bad.length ? 'invalid' : unavailable.length ? 'inconclusive' : semantic === 'pass' ? 'supported' : semantic === 'fail' ? 'refuted' : 'inconclusive'
  return finish(layers, verdict, { assertions, evidence }, limitations)
}

const ROLLUP_TYPES = new Set(['calls', 'references'])
const CONTAINER_KINDS = ['class', 'interface', 'struct', 'record', 'enum', 'trait', 'object']

/** A type's id with the ids of the symbols declared inside it (the same file, within its range); any other symbol stands alone. */
function withMembers(db: Database.Database, id: string): string[] {
  const s = db.prepare('select kind from symbol where id = ?').get(id) as { kind: string } | undefined
  if (!s || !CONTAINER_KINDS.includes(s.kind)) return [id]
  const inside = db.prepare("select t.id from symbol t join symbol s on s.file_id = t.file_id where s.id = ? and t.id <> s.id and t.kind not in ('module', 'namespace', 'project', 'package') and t.start_byte >= s.start_byte and t.end_byte <= s.end_byte").all(id) as Array<{ id: string }>
  return [id, ...inside.map((m) => m.id)]
}

/** One symbol's answer from find_unused (the same evidence and groups), as a claim: unused is supported, a resolved user refutes it, a possible user or a use without a call leaves it open. */
function unusedClaim(db: Database.Database, store: EvidenceStore, id: string, maxRows: number): { outcome: Outcome; detail: string; assertions: string[]; limitations: string[] } {
  const s = db.prepare('select s.kind, f.path from symbol s join file f on f.id = s.file_id where s.id = ?').get(id) as { kind: string; path: string }
  const found = findUnused(db, store, { kinds: [s.kind], pathPrefix: s.path, topLevelOnly: false, includeTests: isTestPath(s.path), includeGenerated: true })
  const row = found.rows.find((r) => r.id === id)
  const limitations = ['Unused means no resolved call, reference, import, inheritance or injection from another symbol uses it, as find_unused decides. A use by reflection, configuration, a string or a call that did not resolve is not seen.']
  if (!row) {
    const assertions = (db.prepare("select distinct assertion_id from edge where dst = ? and src <> dst and resolution = 'resolved' and assertion_id is not null order by assertion_id limit ?").all(id, maxRows) as Array<{ assertion_id: string }>).map((r) => r.assertion_id)
    return { outcome: 'fail', detail: 'A resolved relationship from another symbol uses it.', assertions, limitations }
  }
  if (row.group === 'unused' && found.scans.open.length && s.path.endsWith('.cs') && ['class', 'record'].includes(s.kind)) limitations.push(`${found.scans.open.length} assembly scan(s) (${found.scans.open.slice(0, 3).join('; ')}) name no assembly the index can read, so a scan may register this class.`)
  if (row.group === 'unused') return { outcome: 'pass', detail: 'No resolved relationship from another symbol uses it, and no unresolved site names it.', assertions: [], limitations }
  if (row.scan) return { outcome: 'inconclusive', detail: `No resolved user, but its project is scanned by reflection (${row.scan}), which registers classes at run time; the scan's filter is not read.`, assertions: [], limitations }
  if (row.group === 'possibly_used') return { outcome: 'inconclusive', detail: row.sites ? `No resolved user, but ${row.sites} unresolved or inferred site(s) could use it.` : 'No resolved user, but the language or adapter resolves no use, so none is seen.', assertions: [], limitations }
  return row.by === 'test' ? { outcome: 'fail', detail: 'Only test code uses it.', assertions: [], limitations }
    : { outcome: 'inconclusive', detail: `No code uses it, but it is reachable as a ${row.by === 'framework' ? 'framework registration' : 'public export'}.`, assertions: [], limitations }
}

const finish = (layers: Layer[], verdict: Verdict, dependencies: { assertions: string[]; evidence: string[] }, limitations: string[]) => {
  const names: Layer['name'][] = ['scope', 'resolution', 'semantic', 'integrity', 'replay', 'independent', 'execution']
  for (const name of names) if (!layers.some((l) => l.name === name)) layers.push({ name, outcome: 'not_run', detail: 'Not reached: an earlier layer decided the verdict.' })
  return { layers, verdict, dependencies, limitations }
}
