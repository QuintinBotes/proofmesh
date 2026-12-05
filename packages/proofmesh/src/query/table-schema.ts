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
export type TimelineEntry = Where & { n: number; findings?: Array<{ rule: string; level: string }>; op: string; source: string; version?: string; revision?: string; column?: string; to?: string; type?: string; name?: string; columns?: string[]; ref_table?: string; statement?: string }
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

/** The migration-safety rules (#611) a change can break; see migration-safety.ts for what each means. */
export type Rule = 'non_concurrent_index' | 'drop_column' | 'rename_column' | 'add_not_null' | 'type_change' | 'backfill_in_ddl_transaction'
export type Ev = Where & {
  op: string; source: string; table: string; seq: number
  /** Where in its file the change starts, which orders the changes of one file whose sources (a builder call and a raw string) number them apart. */
  byte: number
  column?: string; to?: string; type?: string; nullable?: boolean; primary_key?: boolean; constraint?: string
  columns?: string[]; ref_table?: string; ref_columns?: string[]; unique?: boolean; timing?: string
  version?: string; down?: string; revision?: string
  default?: boolean; concurrent?: boolean; statement?: string
  /** The safety rules the change breaks, judged against the table as it stood before it. */
  rules?: Rule[]
}
export type State = {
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
  // A change an adapter resolved to a table symbol (EF Core and Alembic, #659) belongs to that table: the edge names it. The rest are matched by the name in their detail.
  // The few migration rows are picked out first: grouped by id straight off the assertion table, the plan walked every assertion in id order (FR11111).
  const rows = db.prepare("with a as materialized (select id, detail, site_path, resolution, target_kind, target_id from assertion where type = 'references' and json_extract(detail, '$.rule') = 'migration') select a.detail, a.site_path as path, min(e.start_line) as line, min(e.start_byte) as byte, t.qualified_name as target from a join assertion_evidence ae on ae.assertion_id = a.id join evidence e on e.id = ae.evidence_id left join symbol t on t.id = a.target_id and a.resolution = 'resolved' and a.target_kind = 'symbol' group by a.id").all() as Array<{ detail: string; path: string; line: number; byte: number; target: string | null }>
  return rows.map((r) => {
    const d = JSON.parse(r.detail) as Record<string, string>
    return {
      path: r.path, line: r.line, byte: r.byte, op: d.op!, source: d.source ?? '', table: r.target ?? d.table!, seq: Number(d.seq ?? 0),
      ...(d.column ? { column: d.column } : {}), ...(d.to ? { to: d.to } : {}), ...(d.type ? { type: d.type } : {}),
      ...(d.nullable ? { nullable: d.nullable === 'true' } : {}), ...(d.primary_key ? { primary_key: true } : {}), ...(d.constraint ? { constraint: d.constraint } : {}),
      ...(d.columns ? { columns: list(d.columns)! } : {}), ...(d.ref_table ? { ref_table: d.ref_table } : {}), ...(d.ref_columns !== undefined ? { ref_columns: list(d.ref_columns) ?? [] } : {}),
      ...(d.unique ? { unique: true } : {}), ...(d.timing ? { timing: d.timing } : {}), ...(d.default ? { default: true } : {}), ...(d.concurrent ? { concurrent: true } : {}), ...(d.statement ? { statement: d.statement } : {}),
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
  return [...all].sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? compareVersion(version(a)!, version(b)!) : 0) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.byte - b.byte || a.seq - b.seq)
}

/** The map with one entry replaced under a new key, in the same place. */
const rekey = <V>(m: Map<string, V>, from: string, to: string, value: V) => new Map([...m].map(([k, v]) => (k === from ? [to, value] : [k, v]) as [string, V]))
const blank = (name: string, view = false): State => ({ name, view, dropped: false, columns: new Map(), indexes: new Map(), keys: new Map(), triggers: new Map(), events: [] })

const squash = (t: string) => lc(t).replace(/\s+/g, '')

/**
 * The safety rules a change breaks (#611, after strong_migrations and Atlas lint), judged against the table as it stood before the change. A table
 * the same file creates is empty, so an index, a NOT NULL or a type on it locks nothing.
 */
function broken(e: Ev, s: State): Rule[] {
  const fresh = s.events.some((x) => x.path === e.path && x.op === 'create_table')
  const col = s.columns.get(lc(e.column ?? ''))
  const out: Rule[] = []
  if (e.op === 'create_index' && !e.concurrent && !fresh) out.push('non_concurrent_index')
  else if (e.op === 'drop_column') out.push('drop_column')
  else if (e.op === 'rename_column') out.push('rename_column')
  else if (e.op === 'add_column' && e.nullable === false && !e.default && !e.primary_key && !fresh) out.push('add_not_null')
  else if (e.op === 'alter_column') {
    if (e.to && lc(e.to) !== lc(e.column!)) out.push('rename_column')
    if (e.nullable === false && col?.nullable !== false && !fresh) out.push('add_not_null')
    if (e.type && !fresh && (!col || squash(col.type) !== squash(e.type))) out.push('type_change')
  }
  return out
}

function fold(db: Database.Database): Map<string, State> {
  const states = new Map<string, State>()
  const at = (e: Ev): Where => ({ path: e.path, line: e.line })
  const get = (name: string) => { const k = lc(name); let s = states.get(k); if (!s) { s = blank(name); states.set(k, s) } return s }
  for (const e of ordered(events(db))) {
    // DROP INDEX in Postgres names no table: the index is found by name.
    const s = e.table === '' ? [...states.values()].find((x) => x.indexes.has(lc(e.constraint ?? '')) || x.triggers.has(lc(e.constraint ?? ''))) : e.op === 'backfill' ? states.get(lc(e.table)) : get(e.table)
    if (!s) continue
    const rules = broken(e, s)
    s.events.push(rules.length ? { ...e, rules } : e)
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
  // A backfill in a migration that also changes the table's structure runs inside the transaction the migration's DDL holds its locks in.
  for (const s of states.values()) {
    for (const [i, e] of s.events.entries()) {
      if (e.op !== 'backfill' || !(e.version !== undefined || e.revision)) continue
      if (s.events.some((x) => x.path === e.path && !['backfill', 'create_table', 'create_view'].includes(x.op))) s.events[i] = { ...e, rules: ['backfill_in_ddl_transaction'] }
    }
  }
  return states
}

const cache = new WeakMap<Database.Database, Map<string, State>>()
const norm = (s: string) => lc(s).replace(/_/g, '')
const ORM_NOTE = 'members are matched to columns by name, ignoring case and underscores, and a member whose type is a mapped entity is taken as a navigation; [Column] and HasColumnName renames, [NotMapped], owned types and value converters are not read, and a Prisma @map, a SQLAlchemy Column name and a Django db_column or foreign key are read from the model; Prisma fields of a type no file here declares, SQLAlchemy Core tables and the implicit id of a Django model are not'

/** Mapped entities compared with the migrated columns, by member name. Entities whose members the snapshot does not declare are listed, not compared. */
function compare(db: Database.Database, table: Table, state: State): OrmEntity[] {
  const ids = table.symbols.map((s) => s.id), among = ids.map(() => '?').join(',')
  const entities = db.prepare(`select distinct s.id, s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved' and e.dst in (${among}) order by s.qualified_name`).all(...ids) as Array<{ id: string; qualified_name: string }>
  const mapped = new Set((db.prepare("select distinct s.qualified_name from edge e join symbol s on s.id = e.src where e.type = 'maps_to' and e.resolution = 'resolved'").all() as Array<{ qualified_name: string }>).map((r) => r.qualified_name.slice(r.qualified_name.lastIndexOf('.') + 1)))
  const members = db.prepare("select s.name, s.qualified_name, s.signature, f.path, s.start_line as line from symbol s join file f on f.id = s.file_id where s.kind in ('property', 'field') and s.qualified_name like ? escape '\\' order by s.start_byte")
  return entities.map((e) => {
    const own = (members.all(`${e.qualified_name.replace(/[\\%_]/g, (c) => `\\${c}`)}.%`) as Array<{ name: string; qualified_name: string; signature: string | null; path: string; line: number }>)
      .filter((m) => !m.qualified_name.slice(e.qualified_name.length + 1).includes('.') && !/^(async )?def /.test(m.signature ?? ''))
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

/** Every table's folded state by lower-cased name, for the safety findings (#611). */
export function schemaStates(db: Database.Database): Map<string, State> {
  let states = cache.get(db)
  if (!states) { states = fold(db); cache.set(db, states) }
  return states
}

/** The folded schema of a table, or undefined when no DDL or migration declares it. `findings` are the safety findings by timeline position. */
export function tableSchema(db: Database.Database, table: Table, findings?: Map<number, Array<{ rule: string; level: string }>>): TableSchema | undefined {
  const s = schemaStates(db).get(lc(table.qualified_name))
  if (!s || !s.events.length) return undefined
  const sources = new Set(s.events.map((e) => e.source))
  return {
    kind: s.view ? 'view' : 'table', ...(s.dropped ? { dropped: true as const } : {}),
    columns: [...s.columns.values()], ...(s.primary ? { primary_key: s.primary } : {}),
    indexes: [...s.indexes.values()], foreign_keys: [...s.keys.values()], triggers: [...s.triggers.values()],
    timeline: s.events.map((e, i) => ({
      n: i + 1, op: e.op, source: e.source, path: e.path, line: e.line,
      ...(findings?.get(i + 1) ? { findings: findings.get(i + 1)! } : {}),
      ...(e.version ? { version: e.version } : {}), ...(e.revision ? { revision: e.revision } : {}), ...(e.column ? { column: e.column } : {}), ...(e.to ? { to: e.to } : {}), ...(e.type ? { type: e.type } : {}),
      ...(e.constraint ? { name: e.constraint } : {}), ...(e.columns ? { columns: e.columns } : {}), ...(e.ref_table ? { ref_table: e.ref_table } : {}), ...(e.statement ? { statement: e.statement } : {}),
    })),
    orm: s.dropped ? [] : compare(db, table, s),
    order: sources.size > 1 ? 'mixed_sources' : 'by_version',
  }
}
