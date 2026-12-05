import type Database from 'better-sqlite3'
import { type Basis, inferredSql } from './basis.js'
import { analyzeImpact, IMPACT_TYPES, type Impact } from './impact.js'

type Reached = { id: string; kind: 'endpoint' | 'job'; qualified_name: string; name: string; path: string; depth: number; basis: Basis }
/** A table and every table symbol that names it, shown as its first declaration in path order. */
export type Table = { id: string; qualified_name: string; name: string; path: string; symbols: Array<{ id: string; qualified_name: string; path: string }> }
export type TableReach = Omit<Table, 'symbols'> & {
  /** Every table symbol of the table, when more than one names it (A36). */
  symbols?: Table['symbols']
  entities: Array<{ id: string; qualified_name: string; via: 'maps_to' | 'inherits' }>
  accessors: Array<{ id: string; qualified_name: string; readers: number }>
  reach: Reached[]
  horizon: boolean
  stopped_by: Impact['stopped_by']
}

type Job = { id: string; qualified_name: string; name: string; path: string }
/** What every table's answer reads from the snapshot as a whole, read once a connection, so a caller asking for many tables (docs) pays for it once (FR11110). */
const perSnapshot = new WeakMap<Database.Database, { tables: Array<Omit<Table, 'symbols'> & { key: string }>; jobOfType: Map<string, Job>; sets: Array<{ id: string; qualified_name: string; signature: string }> }>()
function snapshotFacts(db: Database.Database) {
  let hit = perSnapshot.get(db)
  if (hit) return hit
  // A job's class is reached through its methods, which no edge joins to the class, so a reached method stands for the job that runs its class.
  const jobOfType = new Map<string, Job>()
  for (const r of db.prepare("select j.id, j.qualified_name, j.name, f.path, t.qualified_name as type_qn from edge e join symbol j on j.id = e.src join symbol t on t.id = e.dst join file f on f.id = j.file_id where e.type = 'runs' and e.resolution = 'resolved'").all() as Array<Job & { type_qn: string }>) jobOfType.set(r.type_qn, r)
  hit = {
    tables: db.prepare("select s.id, s.qualified_name, s.name, f.path, lower(s.qualified_name) as key from symbol s join file f on f.id = s.file_id where s.kind = 'table' order by f.path, s.start_byte, s.id").all() as Array<Omit<Table, 'symbols'> & { key: string }>,
    jobOfType,
    sets: db.prepare("select id, qualified_name, signature from symbol where kind = 'property' and (signature like '%DbSet<%' or signature like '%Table<%')").all() as Array<{ id: string; qualified_name: string; signature: string }>,
  }
  perSnapshot.set(db, hit)
  return hit
}

/**
 * The tables a name denotes: its qualified name (`sales.Clients`) or bare name (`Clients`), or any name ignoring case when asked. A table
 * is its name (A36): table symbols sharing a qualified name, ignoring case, are one table, whichever adapter declared each.
 */
export function findTables(db: Database.Database, table: string, ignoreCase = false): Table[] {
  const all = snapshotFacts(db).tables
  const keys = new Set(all.filter((r) => (ignoreCase ? r.name.toLowerCase() === table.toLowerCase() : r.qualified_name === table || r.name === table)).map((r) => r.key))
  const rows = all.filter((r) => keys.has(r.key))
  const tables = new Map<string, Table>()
  for (const { key, ...r } of rows) {
    const symbol = { id: r.id, qualified_name: r.qualified_name, path: r.path }
    const known = tables.get(key)
    if (known) known.symbols.push(symbol)
    else tables.set(key, { ...r, symbols: [symbol] })
  }
  return [...tables.values()].sort((a, b) => (a.qualified_name < b.qualified_name ? -1 : a.qualified_name > b.qualified_name ? 1 : 0))
}

/**
 * Static reach (A9): the endpoints and jobs from which a resolved path leads to the table, breadth first over the impact
 * relationship types, so each depth is the shortest path length. A lower bound: unresolved calls and anything past a limit are not in it.
 */
export function tableReach(db: Database.Database, snapshotId: string, table: Table, maxDepth: number, maxRows: number): TableReach {
  const { symbols, ...shown } = table
  const ids = symbols.map((s) => s.id), among = ids.map(() => '?').join(',')
  const { jobOfType, sets } = snapshotFacts(db)
  const owner = (qn: string) => qn.slice(0, Math.max(0, qn.lastIndexOf('.')))
  const keep = (d: Impact['dependents'][number]) => d.kind === 'endpoint' || d.kind === 'job' || jobOfType.has(owner(d.qualified_name))
  const reach = new Map<string, Reached>()
  /** Adds what a search reached, `hops` further from the table than the search's subjects are. */
  // shortcut: the links that lead from the table to a search's subjects (references of a reader or referrer) are labelled for the search as a whole,
  // inferred only when every link is; keep a per-subject label if mixed links ever matter.
  const add = (dependents: Impact['dependents'], hops: number, linksInferred = false) => {
    for (const d of dependents) {
      const hit = d.kind === 'endpoint' || d.kind === 'job' ? { ...d, kind: d.kind as 'endpoint' | 'job' } : { ...jobOfType.get(owner(d.qualified_name))!, kind: 'job' as const, depth: d.depth + 1 }
      const depth = hit.depth + hops, known = reach.get(hit.id)
      // A job reached through its method is inferred when that method's own chain is.
      const basis: Basis = linksInferred || d.basis === 'inferred' ? 'inferred' : 'observed'
      if (!known || known.depth > depth || (known.depth === depth && known.basis === 'inferred' && basis === 'observed')) reach.set(hit.id, { id: hit.id, kind: hit.kind, qualified_name: hit.qualified_name, name: hit.name, path: hit.path, depth, basis })
    }
  }
  const mapped = db.prepare(`select s.id, s.qualified_name, min(${inferredSql()}) as inferred from edge e join assertion a on a.id = e.assertion_id join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved' and e.dst in (${among}) group by s.id order by s.qualified_name`).all(...ids) as Array<{ id: string; qualified_name: string; inferred: number }>
  // Table-per-hierarchy: a type that inherits a mapped entity, directly or through others, shares its table.
  const entities: TableReach['entities'] = mapped.map((e) => ({ id: e.id, qualified_name: e.qualified_name, via: 'maps_to' as const }))
  const subtypes = db.prepare("select s.id, s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'inherits' and e.resolution = 'resolved' and e.dst = ? order by s.qualified_name")
  const seen = new Set(mapped.map((e) => e.id))
  for (let i = 0; i < entities.length; i++) for (const sub of subtypes.all(entities[i]!.id) as Array<{ id: string; qualified_name: string }>) if (!seen.has(sub.id)) { seen.add(sub.id); entities.push({ ...sub, via: 'inherits' }) }
  // Code reading a DbSet property of a mapped entity queries the table, so its readers reach it one hop further than the property.
  const nameOf = (qn: string) => qn.slice(qn.lastIndexOf('.') + 1)
  const setOf = (signature: string) => /\b(?:I?DbSet|I?Table)<(?:[\w.]*\.)?(\w+)>/.exec(signature)?.[1]
  const accessors = sets.filter((p) => entities.some((e) => nameOf(e.qualified_name) === setOf(p.signature)))
  // An entity with a DbSet is reached only through it (#662): code that merely names the entity type, calls its members or walks a navigation
  // property to it does not query its table. An entity with no DbSet property has no access to follow, so its type's users stand for it.
  const typeUsers = mapped.filter((e) => !accessors.some((p) => setOf(p.signature) === nameOf(e.qualified_name))).map((e) => e.id)
  const r = !mapped.length || typeUsers.length ? analyzeImpact(db, snapshotId, mapped.length ? typeUsers : ids, [...IMPACT_TYPES], mapped.length ? Math.max(0, maxDepth - 1) : maxDepth, maxRows, keep) : undefined
  // The mapping hop is no longer in the walk, so its label is passed on: inferred when every mapping of the entities walked is.
  if (r) add(r.dependents, mapped.length ? 1 : 0, mapped.length > 0 && mapped.filter((e) => typeUsers.includes(e.id)).every((e) => e.inferred === 1))
  const accessorRows = accessors.length ? db.prepare(`select distinct a.source_id as id, a.target_id, ${inferredSql()} as inferred from assertion a where a.type = 'references' and a.resolution = 'resolved' and a.target_id in (${accessors.map(() => '?').join(',')})`).all(...accessors.map((a) => a.id)) as Array<{ id: string; target_id: string; inferred: number }> : []
  // A Set<T>() a repository wraps names no property, but the adapter's site on the entity says the code queries it (#709), so it reads the entity's DbSet too.
  const viaSet = entities.filter((e) => accessors.some((p) => setOf(p.signature) === nameOf(e.qualified_name)))
  const siteRows = viaSet.length ? db.prepare(`select distinct a.source_id as id, a.target_id, ${inferredSql()} as inferred from assertion a where a.type = 'references' and a.resolution = 'resolved' and json_extract(a.detail, '$.rule') in ('efcore_site', 'linq2db_site') and a.target_id in (${viaSet.map(() => '?').join(',')})`).all(...viaSet.map((e) => e.id)) as Array<{ id: string; target_id: string; inferred: number }> : []
  const readers = [...accessorRows, ...siteRows.flatMap((x) => accessors.filter((p) => setOf(p.signature) === nameOf(entities.find((e) => e.id === x.target_id)!.qualified_name)).map((p) => ({ ...x, target_id: p.id })))]
  // A linq2db entity is reached through its sites (#801), so code that names it through GetTable<T>() or a data connection reads the table even when no ITable<T> property wraps it.
  const direct2 = entities.length ? db.prepare(`select distinct a.source_id as id, ${inferredSql()} as inferred from assertion a where a.type = 'references' and a.resolution = 'resolved' and json_extract(a.detail, '$.rule') = 'linq2db_site' and a.target_id in (${entities.map(() => '?').join(',')})`).all(...entities.map((e) => e.id)) as Array<{ id: string; inferred: number }> : []
  const readerIds = [...new Set([...readers, ...direct2].map((x) => x.id))]
  const read = readerIds.length ? analyzeImpact(db, snapshotId, readerIds, [...IMPACT_TYPES], Math.max(0, maxDepth - 1), maxRows, keep) : undefined
  if (read) add(read.dependents, 2, [...readers, ...direct2].every((x) => x.inferred === 1))
  // Code that references the table itself, such as a Prisma Client model access (A36), reaches it one hop further than that code.
  const referrerRows = db.prepare(`select distinct a.source_id as id, ${inferredSql()} as inferred from assertion a where a.type = 'references' and a.resolution = 'resolved' and a.target_id in (${among})`).all(...ids) as Array<{ id: string; inferred: number }>
  const referrers = [...new Set(referrerRows.map((x) => x.id))]
  const direct = referrers.length ? analyzeImpact(db, snapshotId, referrers, [...IMPACT_TYPES], Math.max(0, maxDepth - 1), maxRows, keep) : undefined
  if (direct) add(direct.dependents, 1, referrerRows.every((x) => x.inferred === 1))
  const stopped = r?.stopped_by ?? read?.stopped_by ?? direct?.stopped_by ?? null
  return {
    ...shown, ...(symbols.length > 1 ? { symbols } : {}), entities, stopped_by: stopped,
    horizon: stopped !== null,
    accessors: accessors.map((a) => ({ id: a.id, qualified_name: a.qualified_name, readers: new Set(readers.filter((x) => x.target_id === a.id).map((x) => x.id)).size })),
    reach: [...reach.values()].sort((a, b) => a.depth - b.depth || (a.qualified_name < b.qualified_name ? -1 : a.qualified_name > b.qualified_name ? 1 : a.id < b.id ? -1 : 1)),
  }
}
