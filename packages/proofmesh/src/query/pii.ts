// PII column tags (#614, FR4500 to FR4509): which columns hold personal data, and which endpoints read them. A tag comes from a declared annotation on the
// entity member (EF `[PersonalData]` and `[ProtectedPersonalData]`, and the attributes or decorators `.proofmesh/pii.yaml` names) or from a column-name rule
// (`email`, `phone`, `iban`, `date_of_birth`, ...), and a name-only tag is `inferred`. Values are never read: a tag is a function of the name and of the
// declaration's text. The endpoints are those whose resolved paths read an entity member of a tagged column (the reads `get_property_reads` shows),
// those an imported run observed reading it, and those that run a column site (#663) naming it.
import type Database from 'better-sqlite3'
import { parse } from 'yaml'
import { ProofmeshError } from '../core/errors.js'
import { readRootFile } from '../core/root-file.js'
import { check } from '../core/schemas.js'
import type { EvidenceStore } from '../evidence/store.js'
import type { Catalog } from '../meshstore/catalog.js'
import { analyzeImpact, IMPACT_TYPES } from './impact.js'
import { membersUnder } from './members.js'
import { ormLoads } from './orm-loads.js'
import { inferredSql } from './basis.js'
import { readsModel } from './static-reads.js'
import { findTables, type Table } from './table-reach.js'

export const PII_FILE = '.proofmesh/pii.yaml'
const DEFAULT_ANNOTATIONS = ['PersonalData', 'ProtectedPersonalData']
// Each rule is a regular expression over the snake_case name (`DateOfBirth` is `date_of_birth`), matched as whole words.
const DEFAULT_NAMES: Array<[string, string]> = [
  ['email', 'e_?mail'], ['phone', 'phone|telephone|msisdn|mobile_number'], ['ssn', 'ssn|social_security|national_id|tax_id|tax_number'],
  ['iban', 'iban|bank_account'], ['date_of_birth', 'date_of_birth|dob|birth_date|birthday'], ['name', '(?:first|last|full|given|family|sur)_?name'],
  ['address', '(?:street|home|postal|billing)_address|address_line|postal_code|zip_code'], ['passport', 'passport|driving_licen[cs]e'], ['ip_address', 'ip_address'],
]

export type PiiRules = { annotations: string[]; names: Array<{ tag: string; re: RegExp }>; ignore: Set<string> }
const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase()
const whole = (pattern: string) => new RegExp(`(?:^|_)(?:${pattern})(?:_|$)`)

/** The rules in effect: the defaults, and what the repository's `.proofmesh/pii.yaml` adds or turns off. An invalid file stops the answer. */
export function loadPiiRules(root: string, label: string): PiiRules {
  const text = readRootFile(root, PII_FILE, label)
  let file: { annotations?: string[]; names?: Array<{ tag: string; pattern: string }>; defaults?: boolean; ignore?: string[] } = {}
  if (text !== undefined) {
    let value: unknown
    try { value = parse(text, { maxAliasCount: 0 }) } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${label}: ${PII_FILE}: ${(e as Error).message}`) }
    const problem = check('pii/0.1.schema.json', value)
    if (problem) throw new ProofmeshError('INVALID_ARGUMENT', `${label}: ${PII_FILE} is not a PII rule file 0.1: ${problem}`)
    file = value as typeof file
  }
  const named = [...(file.defaults === false ? [] : DEFAULT_NAMES), ...(file.names ?? []).map((n): [string, string] => [n.tag, n.pattern])]
  try {
    return { annotations: [...new Set([...DEFAULT_ANNOTATIONS, ...(file.annotations ?? [])])], names: named.map(([tag, pattern]) => ({ tag, re: whole(pattern) })), ignore: new Set((file.ignore ?? []).map(snake)) }
  } catch (e) { throw new ProofmeshError('INVALID_ARGUMENT', `${label}: ${PII_FILE}: a name rule is not a regular expression: ${(e as Error).message}`) }
}

export type PiiTag = { tags: string[]; basis: 'declared' | 'inferred'; sources: string[] }
/** The tag of a column or member of this name carrying these annotations, or undefined when nothing marks it. */
export function classify(name: string, annotations: string[], rules: PiiRules): PiiTag | undefined {
  const s = snake(name), tags = annotations.map(snake), sources = annotations.map((a) => `annotation:${a}`)
  if (!rules.ignore.has(s)) for (const r of rules.names) if (r.re.test(s) && !tags.includes(r.tag)) { tags.push(r.tag); sources.push(`name:${r.tag}`) }
  return tags.length ? { tags, basis: annotations.length ? 'declared' : 'inferred', sources } : undefined
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const norm = (s: string) => s.toLowerCase().replace(/_/g, '')
const lc = (s: string) => s.toLowerCase()

type Member = { id: string; name: string; qualified_name: string; path: string; line: number; text: string }
/** The annotations a member's declaration lists before its name: `[PersonalData]` in C#, `@Pii()` in TypeScript. */
function annotationsOf(m: Member, rules: PiiRules): string[] {
  const cut = m.text.search(new RegExp(`\\b${escapeRe(m.name)}\\b\\s*(?:[{=;:?!]|$)`))
  const head = cut < 0 ? m.text : m.text.slice(0, cut)
  const found = new Set<string>()
  for (const a of rules.annotations) if (new RegExp(`[\\[,@]\\s*(?:[\\w.]+\\.)?${escapeRe(a)}(?:Attribute)?\\b`).test(head)) found.add(a)
  return [...found]
}

export type Where = { path: string; line: number }
export type PiiColumn = PiiTag & {
  column: string
  property?: Where & { id: string; qualified_name: string }
  column_symbol?: Where & { id: string }
}

/**
 * The entities whose members are columns of a table: the mapped entities, the types inheriting them (table-per-hierarchy), then the base classes of all of
 * those, for the members they pass down. A base class is never walked back down to its other subclasses: a sibling's members are not this table's (#969).
 * The walk down stops at a subclass mapped to another table (table-per-type, or its own table), and so below it: its members are that table's.
 */
function entitiesOf(db: Database.Database, table: Table): Array<{ id: string; qualified_name: string }> {
  const ids = table.symbols.map((s) => s.id)
  const out = db.prepare(`select distinct s.id, s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved' and e.dst in (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ id: string; qualified_name: string }>
  const seen = new Set(out.map((e) => e.id))
  const step = (col: 'src' | 'dst') => db.prepare(`select s.id, s.qualified_name from edge e join symbol s on s.id = e.${col} where e.type = 'inherits' and e.resolution = 'resolved' and e.${col === 'src' ? 'dst' : 'src'} = ?`)
  const elsewhere = db.prepare("select e.dst from edge e where e.type = 'maps_to' and e.resolution = 'resolved' and e.src = ?").pluck()
  const own = new Set(ids)
  for (const [next, down] of [[step('src'), true], [step('dst'), false]] as const) {
    for (let i = 0; i < out.length; i++) for (const r of next.all(out[i]!.id) as Array<{ id: string; qualified_name: string }>) {
      if (seen.has(r.id) || (down && (elsewhere.all(r.id) as string[]).some((t) => !own.has(t)))) continue
      seen.add(r.id); out.push(r)
    }
  }
  return out
}

/** A table's tagged columns: entity members (declared or by name) and the column symbols a DDL file or migration declares (by name, or by the member of the same name). */
export function piiColumns(db: Database.Database, store: EvidenceStore, rules: PiiRules, table: Table): PiiColumn[] {
  // Each file is read once and each member sliced from its bytes; the members of an entity come from an index, not a scan of every symbol (#730).
  const buffers = new Map<string, Buffer | undefined>(), files = new Map<string, { path: string; hash: string | null }>()
  const fileOf = db.prepare('select path, content_hash as hash from file where id = ?')
  const byColumn = new Map<string, { name: string; member?: Member; column?: Where & { id: string } }>()
  for (const e of entitiesOf(db, table)) {
    for (const r of membersUnder(db, e.qualified_name)) {
      if (r.qualified_name.slice(e.qualified_name.length + 1).includes('.')) continue
      if (!files.has(r.file_id)) files.set(r.file_id, fileOf.get(r.file_id) as { path: string; hash: string | null })
      const file = files.get(r.file_id)!
      if (file.hash && !buffers.has(file.hash)) buffers.set(file.hash, store.read(file.hash))
      const text = file.hash ? (buffers.get(file.hash)?.subarray(r.start_byte, r.end_byte).toString('utf8') ?? '') : ''
      byColumn.set(norm(r.name), { name: r.name, member: { id: r.id, name: r.name, qualified_name: r.qualified_name, path: file.path, line: r.start_line, text } })
    }
  }
  const prefix = `${lc(table.qualified_name)}.`
  for (const c of db.prepare("select s.id, s.qualified_name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind = 'field' and s.signature like 'column%' and lower(s.qualified_name) like ? escape '\\'").all(`${escapeLike(prefix)}%`) as Array<{ id: string; qualified_name: string; path: string; line: number }>) {
    const name = c.qualified_name.slice(prefix.length)
    if (name.includes('.')) continue
    const known = byColumn.get(norm(name))
    byColumn.set(norm(name), { ...known, name, column: { id: c.id, path: c.path, line: c.line } })
  }
  const out: PiiColumn[] = []
  for (const x of byColumn.values()) {
    const tag = classify(x.name, x.member ? annotationsOf(x.member, rules) : [], rules)
    if (tag) out.push({ column: x.name, ...tag, ...(x.member ? { property: { id: x.member.id, qualified_name: x.member.qualified_name, path: x.member.path, line: x.member.line } } : {}), ...(x.column ? { column_symbol: x.column } : {}) })
  }
  return out.sort((a, b) => (a.column < b.column ? -1 : a.column > b.column ? 1 : 0))
}

/** The tag of one symbol: an entity member, or a column symbol (through the member of the same name in an entity mapped to its table). */
export function piiOfSymbol(db: Database.Database, store: EvidenceStore, rules: PiiRules, s: { id: string; kind: string; qualified_name: string; signature: string | null }, tables: (name: string) => Table | undefined): PiiTag | undefined {
  if (s.kind === 'field' && s.signature?.startsWith('column')) {
    const cut = s.qualified_name.lastIndexOf('.'), table = cut > 0 ? tables(s.qualified_name.slice(0, cut)) : undefined
    const hit = table && piiColumns(db, store, rules, table).find((c) => c.column_symbol?.id === s.id)
    return hit ? { tags: hit.tags, basis: hit.basis, sources: hit.sources } : undefined
  }
  if (s.kind !== 'property' && s.kind !== 'field') return undefined
  const owner = s.qualified_name.slice(0, s.qualified_name.lastIndexOf('.'))
  const table = (db.prepare("select t.id, t.qualified_name, t.name from edge e join symbol c on c.id = e.src join symbol t on t.id = e.dst where e.type = 'maps_to' and e.resolution = 'resolved' and c.qualified_name = ? limit 1").get(owner) as { id: string; qualified_name: string; name: string } | undefined)
  const hit = table && piiColumns(db, store, rules, { ...table, path: '', symbols: [{ id: table.id, qualified_name: table.qualified_name, path: '' }] }).find((c) => c.property?.id === s.id)
  return hit ? { tags: hit.tags, basis: hit.basis, sources: hit.sources } : undefined
}

export type Via = 'static_read' | 'observed_read' | 'observed_load' | 'load' | 'raw_sql' | 'write'
export type Evidence = 'resolved' | 'inferred' | 'observed'
export type Reader = {
  endpoint: { id: string | null; qualified_name: string; path: string | null; line: number | null }
  column: string; tags: string[]; tag_basis: PiiTag['basis']
  access: 'read' | 'write'; via: Via[]; evidence: Evidence
}
const BEST: Evidence[] = ['observed', 'resolved', 'inferred']

/**
 * The endpoints that read (or write) a tagged column of the table. Resolved reads are found backwards from each tagged member: the code that reads it
 * (`references` of a read use, outside EF model configuration), then the endpoints that reach that code. A load is counted when its result is returned
 * whole or it selects the column by name, not when a whole-entity load merely brings the column along (over-fetch is get_orm_loads'). Raw SQL counts
 * only when the parsed statement names the column. A site found by pattern is `inferred`; an imported run's reads are `observed`.
 */
export function piiReaders(db: Database.Database, store: EvidenceStore, catalog: Catalog, repositoryId: string, snapshotId: string, table: Table, columns: PiiColumn[], maxDepth: number, maxRows: number, deadline?: number): { readers: Reader[]; horizon: boolean; stopped?: string } {
  const rows = new Map<string, Reader>()
  let horizon = false, stopped: string | undefined
  /** Whether the `deadline` (epoch ms) has passed; the first stage to see it is the one the answer names (#730). */
  const late = (stage: string) => deadline !== undefined && Date.now() > deadline && ((stopped ??= stage), true)
  const byNorm = new Map(columns.map((c) => [norm(c.column), c]))
  const endpointOf = db.prepare("select s.id, s.qualified_name, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind = 'endpoint' and s.qualified_name = ?")
  const add = (endpoint: Reader['endpoint'], c: PiiColumn, access: Reader['access'], via: Via, evidence: Evidence) => {
    const key = `${endpoint.qualified_name}\u0000${norm(c.column)}\u0000${access}`, known = rows.get(key)
    if (!known) rows.set(key, { endpoint, column: c.column, tags: c.tags, tag_basis: c.basis, access, via: [via], evidence })
    else {
      if (!known.via.includes(via)) known.via.push(via)
      if (BEST.indexOf(evidence) < BEST.indexOf(known.evidence)) known.evidence = evidence
    }
  }
  // One walk per distinct set of readers: columns that share a reader, and sites in one function, ask the same question (#730).
  const reaching = new Map<string, Array<ReturnType<typeof analyzeImpact>['dependents'][number]>>()
  const endpointsReaching = (readerIds: string[], depthLeft: number) => {
    if (!readerIds.length) return []
    const key = `${depthLeft}\u0000${[...readerIds].sort().join('\u0000')}`
    let found = reaching.get(key)
    if (!found) {
      const r = analyzeImpact(db, snapshotId, readerIds, [...IMPACT_TYPES], depthLeft, maxRows, (d) => d.kind === 'endpoint')
      if (r.stopped_by || r.totals.dependents > maxRows) horizon = true
      found = r.dependents.filter((d) => d.kind === 'endpoint')
      reaching.set(key, found)
    }
    return found
  }
  const sym = (d: { id: string; qualified_name: string; path: string }): Reader['endpoint'] => ({ id: d.id, qualified_name: d.qualified_name, path: d.path, line: (endpointOf.get(d.qualified_name) as { line: number } | undefined)?.line ?? null })

  const config = readsModel(db).config
  const refs = db.prepare(`select a.source_id as id, a.detail, ${inferredSql()} as inferred from assertion a where a.type = 'references' and a.resolution = 'resolved' and a.target_id = ?`)
  for (const c of columns) {
    if (!c.property) continue
    if (late('static reads')) break
    // C# says how a member is used (`use`: read, write, read_write); TypeScript says `access` (a key in a where clause is a write there, not a read of the column).
    const isRead = (detail: string | null) => {
      const d = (detail ? JSON.parse(detail) : {}) as { access?: string; use?: string }
      return d.access !== undefined ? d.access === 'read' : (d.use ?? 'read').split(',').some((u) => u === 'read' || u === 'read_write')
    }
    const readers = (refs.all(c.property.id) as Array<{ id: string; detail: string | null; inferred: number }>).filter((r) => !config.has(r.id) && isRead(r.detail))
    const inferred = readers.length > 0 && readers.every((r) => r.inferred === 1)
    for (const d of endpointsReaching([...new Set(readers.map((r) => r.id))], maxDepth)) add(sym(d), c, 'read', 'static_read', inferred || d.basis === 'inferred' ? 'inferred' : 'resolved')
  }

  // What an imported run saw: the properties of the table's entities, by endpoint.
  const entities = new Set(entitiesOf(db, table).map((e) => e.qualified_name))
  for (const r of catalog.propertyReads(repositoryId, [...entities])) {
    const c = byNorm.get(norm(r.property))
    if (!c || (r.declaring_type && !entities.has(r.declaring_type))) continue
    add((endpointOf.get(r.endpoint) ? sym(endpointOf.get(r.endpoint) as { id: string; qualified_name: string; path: string }) : { id: null, qualified_name: r.endpoint, path: null, line: null }), c, 'read', r.read_kind === 'orm' ? 'observed_load' : 'observed_read', 'observed')
  }

  // Column sites (#663): found by pattern, so inferred.
  const sites = stopped ? { loads: [], writes: [], raw: [] } : ormLoads(db, store, { ...(deadline === undefined ? {} : { deadline }) })
  if ('stopped' in sites) late('column sites (the source scan)')
  const here = (name: string | null) => name !== null && (lc(name) === lc(table.qualified_name) || lc(name.split('.').pop()!) === lc(table.name))
  const site = (fnId: string, names: string[], access: Reader['access'], via: Via) => {
    const hit = names.map((n) => byNorm.get(norm(n))).filter((c): c is PiiColumn => c !== undefined)
    if (hit.length && !late('column sites (the walk from each site)')) for (const d of endpointsReaching([fnId], maxDepth)) for (const c of hit) add(sym(d), c, access, via, 'inferred')
  }
  for (const l of sites.loads) if (here(l.table)) site(l.symbol_id, l.select ?? (l.returned ? l.loaded : []), 'read', 'load')
  for (const w of sites.writes) if (here(w.table)) site(w.symbol_id, w.columns, 'write', 'write')
  for (const r of sites.raw) if (r.resolved) for (const access of ['read', 'write'] as const) site(r.symbol_id, r.columns.filter((c) => c.access === access && here(c.table)).map((c) => c.column), access, access === 'read' ? 'raw_sql' : 'write')
  const readers = [...rows.values()].sort((a, b) => (a.endpoint.qualified_name < b.endpoint.qualified_name ? -1 : a.endpoint.qualified_name > b.endpoint.qualified_name ? 1 : a.column < b.column ? -1 : a.column > b.column ? 1 : a.access < b.access ? -1 : 1))
  return { readers, horizon: horizon || stopped !== undefined, ...(stopped ? { stopped } : {}) }
}

/** Every endpoint that reads a tagged column of any table, one finding per endpoint and table (#614). Nothing is computed for a snapshot with no tagged column. */
export function piiFindings(db: Database.Database, store: EvidenceStore, catalog: Catalog, repositoryId: string, snapshotId: string, rules: PiiRules, maxDepth: number, maxRows: number) {
  const tables = new Map<string, Table>()
  for (const name of db.prepare("select distinct lower(name) from symbol where kind = 'table'").pluck().all() as string[]) for (const t of findTables(db, name, true)) tables.set(lc(t.qualified_name), t)
  const out: Array<ReturnType<typeof piiFinding>> = []
  for (const t of tables.values()) {
    const columns = piiColumns(db, store, rules, t)
    if (!columns.length) continue
    const first = columns[0]!, by = new Map<string, Reader[]>()
    for (const r of piiReaders(db, store, catalog, repositoryId, snapshotId, t, columns, maxDepth, maxRows).readers.filter((x) => x.access === 'read')) by.set(r.endpoint.qualified_name, [...(by.get(r.endpoint.qualified_name) ?? []), r])
    for (const reads of by.values()) out.push(piiFinding(t, reads[0]!.endpoint, reads, first.property ?? first.column_symbol!))
  }
  return out
}

/** The finding get_findings lists for an endpoint that reads tagged columns of a table, shaped like an imported one. */
export function piiFinding(table: Table, endpoint: Reader['endpoint'], reads: Reader[], fallback: Where) {
  const columns = reads.map((r) => ({ column: r.column, tags: r.tags, basis: r.tag_basis, via: r.via, evidence: r.evidence }))
  const declared = columns.some((c) => c.basis === 'declared')
  return {
    import: 'proofmesh', tool: 'proofmesh pii', rule: 'pii_exposure', level: declared ? 'warning' : 'note',
    message: `${endpoint.qualified_name} reads personal data of ${table.qualified_name}: ${columns.map((c) => `${c.column} (${c.tags.join(', ')}${c.basis === 'inferred' ? ', inferred from the name' : ''})`).join('; ')}.`,
    path: endpoint.path ?? fallback.path, line: (endpoint.line ?? fallback.line) as number | null, end_line: null, rank: null, precision: null,
    symbol: endpoint.id ? { id: endpoint.id, kind: 'endpoint', name: endpoint.qualified_name, qualified_name: endpoint.qualified_name } : null, stale: null,
    pii: { table: table.qualified_name, endpoint: endpoint.qualified_name, columns },
  }
}
