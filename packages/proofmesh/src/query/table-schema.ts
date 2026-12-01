import type Database from 'better-sqlite3'
import type { Table } from './table-reach.js'

/**
 * Schema facts (#609): a table's columns, indexes, keys and triggers as its DDL and migration files leave them, the ordered changes that got them
 * there, and the mapped ORM entities compared with the result. The adapters record each change as a `references` relationship of rule `migration`
 * (SQL, Alembic and EF Core migrations, one shape); this folds them in migration order. A table is its qualified name, ignoring case (A36), the
 * same identity the ORM mappings and the query observations use.
 */
export type Where = { path: string; line: number }
export type SchemaColumn = Where & { name: string; type: string; nullable: boolean | null; primary_key?: true }
export type SchemaIndex = Where & { name: string; columns: string[]; unique: boolean }
export type SchemaKey = Where & { name: string | null; columns: string[]; ref_table: string; ref_columns: string[] }
export type SchemaTrigger = Where & { name: string; timing: string }
export type TimelineEntry = Where & { n: number; op: string; source: string; version?: string; revision?: string; column?: string; to?: string; type?: string; name?: string; columns?: string[]; ref_table?: string }
export type OrmEntity = { id: string; qualified_name: string; compared: boolean; entity_only: Array<Where & { member: string }>; table_only: Array<Where & { column: string }>; note: string }
export type TableSchema = {
  kind: 'table' | 'view'
  dropped?: true
  columns: SchemaColumn[]; primary_key?: Where & { name: string | null; columns: string[] }
  indexes: SchemaIndex[]; foreign_keys: SchemaKey[]; triggers: SchemaTrigger[]
  timeline: TimelineEntry[]
  orm: OrmEntity[]
  /** Set when the changes come from more than one tool, whose versions have no order between them. */
  order: 'by_version' | 'mixed_sources'
}

type Ev = Where & {
  op: string; source: string; table: string; seq: number
  column?: string; to?: string; type?: string; nullable?: boolean; primary_key?: boolean; constraint?: string
  columns?: string[]; ref_table?: string; ref_columns?: string[]; unique?: boolean; timing?: string
  version?: string; down?: string; revision?: string
}
type State = {
  name: string; view: boolean; dropped: boolean
  columns: Map<string, SchemaColumn>; indexes: Map<string, SchemaIndex>; keys: Map<string, SchemaKey>; triggers: Map<string, SchemaTrigger>
  primary?: TableSchema['primary_key']; events: Ev[]
}

const list = (s: string | undefined) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined)
const lc = (s: string) => s.toLowerCase()

/** A version's numeric parts compared as numbers, so `V10` follows `V2` and a 14-digit timestamp is no overflow. */
function compareVersion(a: string, b: string): number {
  const x = a.split('.').map((p) => BigInt(p || 0)), y = b.split('.').map((p) => BigInt(p || 0))
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0n) - (y[i] ?? 0n)
    if (d !== 0n) return d < 0n ? -1 : 1
  }
  return 0
}

function events(db: Database.Database): Ev[] {
  const rows = db.prepare("select a.detail, a.site_path as path, min(e.start_line) as line from assertion a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id where a.type = 'references' and json_extract(a.detail, '$.rule') = 'migration' group by a.id").all() as Array<{ detail: string; path: string; line: number }>
  return rows.map((r) => {
    const d = JSON.parse(r.detail) as Record<string, string>
    return {
      path: r.path, line: r.line, op: d.op!, source: d.source ?? '', table: d.table!, seq: Number(d.seq ?? 0),
      ...(d.column ? { column: d.column } : {}), ...(d.to ? { to: d.to } : {}), ...(d.type ? { type: d.type } : {}),
      ...(d.nullable ? { nullable: d.nullable === 'true' } : {}), ...(d.primary_key ? { primary_key: true } : {}), ...(d.constraint ? { constraint: d.constraint } : {}),
      ...(d.columns ? { columns: list(d.columns)! } : {}), ...(d.ref_table ? { ref_table: d.ref_table } : {}), ...(d.ref_columns !== undefined ? { ref_columns: list(d.ref_columns) ?? [] } : {}),
      ...(d.unique ? { unique: true } : {}), ...(d.timing ? { timing: d.timing } : {}),
      ...(d.version ? { version: d.version } : {}), ...(d.down !== undefined ? { down: d.down } : {}), ...(d.revision ? { revision: d.revision } : {}),
    }
  })
}

/**
 * The order the changes were applied in: unversioned DDL first (a baseline), then versioned migrations by version, repeatable Flyway scripts last.
 * An Alembic revision's version is its distance from the root of the chain `down_revision` links. Within a file, source order.
 */
function ordered(all: Ev[]): Ev[] {
  const down = new Map<string, string[]>()
  for (const e of all) if (e.revision && e.down !== undefined) down.set(e.revision, list(e.down) ?? [])
  const depth = new Map<string, number>()
  const depthOf = (rev: string, seen = new Set<string>()): number => {
    if (depth.has(rev)) return depth.get(rev)!
    if (seen.has(rev)) return 0
    seen.add(rev)
    const d = Math.max(-1, ...(down.get(rev) ?? []).map((p) => (down.has(p) ? depthOf(p, seen) : -1))) + 1
    depth.set(rev, d)
    return d
  }
  const version = (e: Ev): string | undefined => (e.source === 'alembic' && e.revision ? String(depthOf(e.revision)) : e.version)
  const rank = (e: Ev) => { const v = version(e); return v === undefined ? 0 : v === 'R' ? 2 : 1 }
  return [...all].sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? compareVersion(version(a)!, version(b)!) : 0) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.seq - b.seq)
}

/** The map with one entry replaced under a new key, in the same place. */
const rekey = <V>(m: Map<string, V>, from: string, to: string, value: V) => new Map([...m].map(([k, v]) => (k === from ? [to, value] : [k, v]) as [string, V]))
const blank = (name: string, view = false): State => ({ name, view, dropped: false, columns: new Map(), indexes: new Map(), keys: new Map(), triggers: new Map(), events: [] })

function fold(db: Database.Database): Map<string, State> {
  const states = new Map<string, State>()
  const at = (e: Ev): Where => ({ path: e.path, line: e.line })
  const get = (name: string) => { const k = lc(name); let s = states.get(k); if (!s) { s = blank(name); states.set(k, s) } return s }
  for (const e of ordered(events(db))) {
    // DROP INDEX in Postgres names no table: the index is found by name.
    const s = e.table === '' ? [...states.values()].find((x) => x.indexes.has(lc(e.constraint ?? '')) || x.triggers.has(lc(e.constraint ?? ''))) : get(e.table)
    if (!s) continue
    s.events.push(e)
    const key = lc(e.column ?? '')
    switch (e.op) {
      // A table created again without a drop in between (two tools declaring it, or `IF NOT EXISTS`) keeps what it has.
      case 'create_table': case 'create_view': { if (s.dropped) { const fresh = blank(s.name, e.op === 'create_view'); fresh.events = s.events; states.set(lc(e.table), fresh) } else s.view = e.op === 'create_view'; break }
      case 'drop_table': case 'drop_view': { s.dropped = true; s.columns.clear(); s.indexes.clear(); s.keys.clear(); s.triggers.clear(); delete s.primary; break }
      case 'rename_table': { states.delete(lc(e.table)); s.name = e.to!; s.dropped = false; states.set(lc(e.to!), s); break }
      case 'add_column':
        s.columns.set(key, { name: e.column!, type: e.type ?? '', nullable: e.nullable ?? null, ...(e.primary_key ? { primary_key: true as const } : {}), ...at(e) })
        if (e.primary_key && !s.primary) s.primary = { name: null, columns: [e.column!], ...at(e) }
        break
      case 'drop_column': s.columns.delete(key); break
      case 'rename_column': { const c = s.columns.get(key); if (c) s.columns = rekey(s.columns, key, lc(e.to!), { ...c, name: e.to! }); break }
      case 'alter_column': {
        const c = s.columns.get(key)
        if (c) s.columns = rekey(s.columns, key, lc(e.to ?? e.column!), { ...c, ...(e.to ? { name: e.to } : {}), ...(e.type ? { type: e.type } : {}), ...(e.nullable !== undefined ? { nullable: e.nullable } : {}) })
        break
      }
      case 'create_index': s.indexes.set(lc(e.constraint!), { name: e.constraint!, columns: e.columns ?? [], unique: !!e.unique, ...at(e) }); break
      case 'drop_index': s.indexes.delete(lc(e.constraint!)); break
      case 'add_primary_key': {
        s.primary = { name: e.constraint ?? null, columns: e.columns ?? [], ...at(e) }
        for (const c of e.columns ?? []) { const col = s.columns.get(lc(c)); if (col) s.columns.set(lc(c), { ...col, primary_key: true, nullable: false }) }
        break
      }
      case 'add_foreign_key': s.keys.set(lc(e.constraint ?? `${e.columns?.join('_')}->${e.ref_table}`), { name: e.constraint ?? null, columns: e.columns ?? [], ref_table: e.ref_table!, ref_columns: e.ref_columns ?? [], ...at(e) }); break
      case 'drop_constraint': { const k = lc(e.constraint ?? ''); if (k === 'primary_key' || s.primary?.name === e.constraint) delete s.primary; s.keys.delete(k); s.indexes.delete(k); break }
      case 'create_trigger': s.triggers.set(lc(e.constraint!), { name: e.constraint!, timing: e.timing ?? '', ...at(e) }); break
      case 'drop_trigger': s.triggers.delete(lc(e.constraint!)); break
    }
  }
  return states
}

const cache = new WeakMap<Database.Database, Map<string, State>>()
const norm = (s: string) => lc(s).replace(/_/g, '')
const ORM_NOTE = 'members are matched to columns by name, ignoring case and underscores, and a member whose type is a mapped entity is taken as a navigation; [Column] and HasColumnName renames, [NotMapped], owned types and value converters are not read'

/** Mapped entities compared with the migrated columns, by member name. Entities whose members the snapshot does not declare are listed, not compared. */
function compare(db: Database.Database, table: Table, state: State): OrmEntity[] {
  const ids = table.symbols.map((s) => s.id), among = ids.map(() => '?').join(',')
  const entities = db.prepare(`select distinct s.id, s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved' and e.dst in (${among}) order by s.qualified_name`).all(...ids) as Array<{ id: string; qualified_name: string }>
  const mapped = new Set((db.prepare("select distinct s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved'").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name.slice(r.qualified_name.lastIndexOf('.') + 1)))
  const members = db.prepare("select s.name, s.qualified_name, s.signature, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind in ('property', 'field') and s.qualified_name like ? escape '\\' order by s.start_byte")
  return entities.map((e) => {
    const own = (members.all(`${e.qualified_name.replace(/[\\%_]/g, (c) => `\\${c}`)}.%`) as Array<{ name: string; qualified_name: string; signature: string | null; path: string; line: number }>)
      .filter((m) => !m.qualified_name.slice(e.qualified_name.length + 1).includes('.'))
      .filter((m) => { const type = (m.signature ?? '').slice(0, Math.max(0, (m.signature ?? '').lastIndexOf(' '))); return ![...mapped].some((n) => new RegExp(`\\b${n}\\b`).test(type)) })
    if (!own.length) return { id: e.id, qualified_name: e.qualified_name, compared: false, entity_only: [], table_only: [], note: 'the snapshot declares no member symbols for this entity, so it is not compared' }
    const columns = new Map([...state.columns.values()].map((c) => [norm(c.name), c]))
    const names = new Set(own.map((m) => norm(m.name)))
    return {
      id: e.id, qualified_name: e.qualified_name, compared: true, note: ORM_NOTE,
      entity_only: own.filter((m) => !columns.has(norm(m.name))).map((m) => ({ member: m.name, path: m.path, line: m.line })),
      table_only: [...columns.entries()].filter(([k]) => !names.has(k)).map(([, c]) => ({ column: c.name, path: c.path, line: c.line })),
    }
  })
}

/** The folded schema of a table, or undefined when no DDL or migration declares it. */
export function tableSchema(db: Database.Database, table: Table): TableSchema | undefined {
  let states = cache.get(db)
  if (!states) { states = fold(db); cache.set(db, states) }
  const s = states.get(lc(table.qualified_name))
  if (!s || !s.events.length) return undefined
  const sources = new Set(s.events.map((e) => e.source))
  return {
    kind: s.view ? 'view' : 'table', ...(s.dropped ? { dropped: true as const } : {}),
    columns: [...s.columns.values()], ...(s.primary ? { primary_key: s.primary } : {}),
    indexes: [...s.indexes.values()], foreign_keys: [...s.keys.values()], triggers: [...s.triggers.values()],
    timeline: s.events.map((e, i) => ({
      n: i + 1, op: e.op, source: e.source, path: e.path, line: e.line,
      ...(e.version ? { version: e.version } : {}), ...(e.revision ? { revision: e.revision } : {}), ...(e.column ? { column: e.column } : {}), ...(e.to ? { to: e.to } : {}), ...(e.type ? { type: e.type } : {}),
      ...(e.constraint ? { name: e.constraint } : {}), ...(e.columns ? { columns: e.columns } : {}), ...(e.ref_table ? { ref_table: e.ref_table } : {}),
    })),
    orm: s.dropped ? [] : compare(db, table, s),
    order: sources.size > 1 ? 'mixed_sources' : 'by_version',
  }
}
