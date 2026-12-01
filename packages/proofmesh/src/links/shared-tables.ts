// Shared tables (#610): the tables two or more workspace members reach, with each member's reader and writer sites. Computed once, when the
// link file is sealed, from the member snapshots; a query only reads the rows back. A table is keyed as get_table_reach keys it (A36): its
// qualified name, lower-cased, whichever adapter declared it.
import type Database from 'better-sqlite3'
import { inferredSql, type Basis } from '../query/basis.js'
import type { ServiceMap } from '../services/identity.js'

type Member = { repository_id: string; name: string; db: Database.Database }
export type Role = 'reader' | 'writer' | 'unclassified' | 'migration'
export type Identity = 'schema_qualified_name' | 'bare_name' | 'case_insensitive_name' | 'convention_name'
export type Site = { source_symbol_id: string; source_key: string; qualified_name: string; path: string; line: number; operation: string; role: Role; basis: Basis; service: string | null }
export type Holding = { repository_id: string; qualified_name: string; symbol_id: string; path: string; services: string[]; convention: boolean; sites: Site[] }
export type SharedTable = { key: string; name: string; basis: Basis; identity: Identity; holdings: Holding[] }

// Prisma Client operations: `findMany`, `count`, `aggregate`, `groupBy` read; `create*`, `update*`, `upsert`, `delete*` write.
const READS = /^(find|count|aggregate|groupBy)/, WRITES = /^(create|update|upsert|delete)/
const roleOf = (operation: string): Role => (READS.test(operation) ? 'reader' : WRITES.test(operation) ? 'writer' : 'unclassified')

const all = <T>(db: Database.Database, sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[]
const marks = (xs: unknown[]) => xs.map(() => '?').join(',')

/** The service of the map whose code holds a path: the deepest service of the repository that is, or contains, that directory. */
function serviceAt(map: ServiceMap | undefined, repository: string, file: string): string | null {
  const own = (map?.services ?? []).filter((s) => s.repository === repository && (s.path === '.' || file === s.path || file.startsWith(`${s.path.replace(/\/$/, '')}/`)))
  return own.sort((a, b) => (b.path === '.' ? 0 : b.path.length) - (a.path === '.' ? 0 : a.path.length))[0]?.id ?? null
}

/** A member's tables by key, each with the ids of its table symbols in path order. */
function tablesOf(m: Member): Map<string, Array<{ id: string; qualified_name: string; path: string }>> {
  const out = new Map<string, Array<{ id: string; qualified_name: string; path: string }>>()
  for (const r of all<{ id: string; qualified_name: string; path: string }>(m.db, "select s.id, s.qualified_name, f.path from symbol s join file f on f.id = s.file_id where s.kind = 'table' order by f.path, s.start_byte, s.id")) {
    const key = r.qualified_name.toLowerCase()
    ;(out.get(key) ?? out.set(key, []).get(key)!).push(r)
  }
  return out
}

/** The code of one member that reaches the table symbols `ids`: references to them (a Prisma Client access names its operation), and readers of a DbSet property of a mapped entity. */
function sitesOf(m: Member, ids: string[], map: ServiceMap | undefined, key: string): Site[] {
  const select = `select a.source_id as id, src.stable_key as source_key, src.qualified_name, f.path, src.start_line as line, ${inferredSql()} as inferred`
  const from = 'from assertion a join symbol src on src.id = a.source_id join file f on f.id = src.file_id'
  const direct = all<{ id: string; source_key: string; qualified_name: string; path: string; line: number; inferred: number; operation: string | null }>(m.db,
    `${select}, json_extract(a.detail, '$.operation') as operation ${from} where a.type = 'references' and a.resolution = 'resolved' and a.source_kind = 'symbol' and a.target_id in (${marks(ids)})`, ...ids)
  const mapped = new Set(all<{ qualified_name: string }>(m.db, `select distinct s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved' and e.dst in (${marks(ids)})`, ...ids).map((e) => e.qualified_name.slice(e.qualified_name.lastIndexOf('.') + 1)))
  const accessors = mapped.size ? all<{ id: string; signature: string }>(m.db, "select id, signature from symbol where kind = 'property' and signature like '%DbSet<%'").filter((p) => mapped.has(/I?DbSet<(?:[\w.]*\.)?(\w+)>/.exec(p.signature)?.[1] ?? '')) : []
  const viaSet = accessors.length ? all<typeof direct[number]>(m.db, `${select}, null as operation ${from} where a.type = 'references' and a.resolution = 'resolved' and a.source_kind = 'symbol' and a.target_id in (${marks(accessors)})`, ...accessors.map((a) => a.id)) : []
  // One site per symbol, role and operation; it is inferred only when every assertion behind it is.
  const sites = new Map<string, Site>()
  // The files whose migrations alter the table (#659): a migration an adapter resolved to a table symbol (EF Core, Alembic) is an edge to it; the rest name their table, so they are matched here by the key every member's table has.
  // Only a versioned migration or an Alembic revision is one: a baseline DDL file declares the table. One site per file: its changes in order as the operation, at its first one.
  const altered = all<{ id: string; path: string; op: string; line: number }>(m.db,
    `select f.id, f.path, json_extract(a.detail, '$.op') as op, min(e.start_line) as line from assertion a join file f on f.id = a.source_id join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id
     where a.type = 'references' and a.source_kind = 'file' and json_extract(a.detail, '$.rule') = 'migration' and coalesce(json_extract(a.detail, '$.version'), json_extract(a.detail, '$.revision')) is not null and (a.target_id in (${marks(ids)}) or (a.target_id is null and lower(json_extract(a.detail, '$.table')) = ?)) group by a.id order by f.path, e.start_byte`, ...ids, key)
  const files = new Map<string, { id: string; line: number; ops: string[] }>()
  for (const r of altered) { const known = files.get(r.path) ?? files.set(r.path, { id: r.id, line: r.line, ops: [] }).get(r.path)!; known.line = Math.min(known.line, r.line); if (!known.ops.includes(r.op)) known.ops.push(r.op) }
  for (const [file, f] of files) sites.set(`${f.id}\u0000migration`, { source_symbol_id: f.id, source_key: file, qualified_name: file, path: file, line: f.line, operation: f.ops.join(','), role: 'migration', basis: 'observed', service: serviceAt(map, m.name, file) })
  for (const r of [...direct, ...viaSet]) {
    const operation = r.operation ?? '', role = roleOf(operation), key = `${r.id}\u0000${role}\u0000${operation}`, known = sites.get(key)
    if (known) { if (!r.inferred) known.basis = 'observed'; continue }
    sites.set(key, { source_symbol_id: r.id, source_key: r.source_key, qualified_name: r.qualified_name, path: r.path, line: r.line, operation, role, basis: r.inferred ? 'inferred' : 'observed', service: serviceAt(map, m.name, r.path) })
  }
  return [...sites.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.source_symbol_id < b.source_symbol_id ? -1 : 1)))
}

/**
 * The tables that two or more members declare or reach. Table identity rests on the name alone: it is `observed` only when every member
 * spells it with the same schema (`sales.orders`) and maps it explicitly, and `inferred` for a bare name, another spelling or a naming convention.
 */
export function sharedTables(members: Member[], services?: ServiceMap): SharedTable[] {
  members = [...members].sort((a, b) => (a.name < b.name ? -1 : 1))
  const tables = new Map(members.map((m) => [m, tablesOf(m)]))
  const keys = new Map<string, number>()
  for (const t of tables.values()) for (const k of t.keys()) keys.set(k, (keys.get(k) ?? 0) + 1)
  const out: SharedTable[] = []
  for (const key of [...keys].filter(([, n]) => n > 1).map(([k]) => k).sort()) {
    const holdings: Holding[] = []
    for (const m of members) {
      const symbols = tables.get(m)!.get(key)
      if (!symbols) continue
      const ids = symbols.map((s) => s.id)
      // A table mapped only by a naming convention (Prisma without @@map) is the entity's name, not a declaration of the table.
      const mappings = all<{ inferred: number }>(m.db, `select ${inferredSql()} as inferred from assertion a where a.type = 'maps_to' and a.resolution = 'resolved' and a.target_id in (${marks(ids)})`, ...ids)
      const sites = sitesOf(m, ids, services, key)
      const owners = [...new Set([...symbols.map((s) => serviceAt(services, m.name, s.path)), ...sites.map((s) => s.service)].filter((s): s is string => !!s))].sort()
      holdings.push({ repository_id: m.repository_id, qualified_name: symbols[0]!.qualified_name, symbol_id: symbols[0]!.id, path: symbols[0]!.path, services: owners, convention: mappings.length > 0 && mappings.every((x) => x.inferred === 1), sites })
    }
    const spellings = new Set(holdings.map((h) => h.qualified_name))
    const identity: Identity = holdings.some((h) => h.convention) ? 'convention_name' : spellings.size > 1 ? 'case_insensitive_name' : [...spellings][0]!.includes('.') ? 'schema_qualified_name' : 'bare_name'
    out.push({ key, name: holdings[0]!.qualified_name, basis: identity === 'schema_qualified_name' ? 'observed' : 'inferred', identity, holdings })
  }
  return out
}

/** Writes the shared tables into a link file being sealed. */
export function writeSharedTables(db: Database.Database, tables: SharedTable[]): void {
  const table = db.prepare('insert into shared_table (key, name, basis, identity) values (?, ?, ?, ?)')
  const held = db.prepare('insert into shared_table_member (key, repository_id, qualified_name, symbol_id, path, services) values (?, ?, ?, ?, ?, ?)')
  const site = db.prepare('insert into shared_table_site (key, repository_id, source_symbol_id, source_key, qualified_name, path, line, operation, role, basis, service) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  for (const t of tables) {
    table.run(t.key, t.name, t.basis, t.identity)
    for (const h of t.holdings) {
      held.run(t.key, h.repository_id, h.qualified_name, h.symbol_id, h.path, JSON.stringify(h.services))
      for (const s of h.sites) site.run(t.key, h.repository_id, s.source_symbol_id, s.source_key, s.qualified_name, s.path, s.line, s.operation, s.role, s.basis, s.service)
    }
  }
}

/** The shared tables a sealed link file holds, or null when it predates format 0.4. `only` is a table's name, bare or qualified, without case. */
export function readSharedTables(links: Database.Database, only?: string) {
  if (!links.prepare("select 1 from sqlite_master where name = 'shared_table'").get()) return null
  const want = only?.toLowerCase()
  const tables = all<{ key: string; name: string; basis: Basis; identity: Identity }>(links, 'select key, name, basis, identity from shared_table order by key').filter((t) => !want || t.key === want || t.key.endsWith(`.${want}`))
  const held = links.prepare('select h.repository_id, h.qualified_name, h.symbol_id, h.path, h.services from shared_table_member h join member m using (repository_id) where h.key = ? order by m.name')
  const sites = links.prepare('select source_symbol_id as symbol_id, source_key, qualified_name, path, line, operation, role, basis, service from shared_table_site where key = ? and repository_id = ? order by path, line, source_symbol_id, role, operation')
  return tables.map((t) => ({
    ...t,
    repositories: (held.all(t.key) as Array<{ repository_id: string; qualified_name: string; symbol_id: string; path: string; services: string }>).map((h) => {
      const rows = (sites.all(t.key, h.repository_id) as Array<Omit<Site, 'operation' | 'source_symbol_id'> & { symbol_id: string; operation: string }>).map(({ operation, ...s }) => ({ ...s, operation: operation || null }))
      return { ...h, services: JSON.parse(h.services) as string[], readers: rows.filter((s) => s.role === 'reader'), writers: rows.filter((s) => s.role === 'writer'), unclassified: rows.filter((s) => s.role === 'unclassified'), migrations: rows.filter((s) => s.role === 'migration') }
    }),
  }))
}
