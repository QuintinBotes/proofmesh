// Rails migrations and schema.rb (#659): the `up` (else `change`) method of a `db/migrate/<timestamp>_name.rb` class, and the `create_table` blocks of
// `db/schema.rb`, read as the changes the SQL reader's `Op` describes. Nothing runs: a table or column that is not a symbol or string literal makes its
// call be skipped, `down` and the `dir.down` branch of a `reversible` are not read, and `execute "..."` of a literal is read as SQL.
import type { Node } from 'web-tree-sitter'
import { sqlOps, type Op } from './schema.js'

/** A migration's version is its file's timestamp (`db/migrate/20240101120000_add_x.rb`); `db/schema.rb` (and `db/<name>_schema.rb`) is the baseline and has none. */
export function railsFile(file: string): { kind: 'migration'; version: string } | { kind: 'schema' } | undefined {
  const m = /(?:^|\/)db\/(?:[\w-]+\/)?migrate\/(\d+)_[^/]*\.rb$/.exec(file)
  if (m) return { kind: 'migration', version: m[1]! }
  return /(?:^|\/)db\/(?:\w+_)?schema\.rb$/.test(file) ? { kind: 'schema' } : undefined
}

export const strip = (t: string) => t.replace(/^:/, '')
/** A symbol or a string without interpolation: `:orders`, `"orders"`. */
export function name(n: Node | undefined): string | undefined {
  if (!n) return undefined
  if (n.type === 'simple_symbol') return strip(n.text)
  if (n.type === 'string' && !n.namedChildren.some((c) => c.type === 'interpolation')) return n.namedChildren.filter((c) => c.type === 'string_content').map((c) => c.text).join('')
  return undefined
}
export const names = (n: Node | undefined): string[] | undefined => {
  if (n?.type === 'array') { const all = n.namedChildren.map(name); return all.every((x) => x !== undefined) ? (all as string[]) : undefined }
  const one = name(n)
  return one === undefined ? undefined : [one]
}
export type Args = { positional: Node[]; options: Map<string, Node> }
const optionKey = (k: Node) => k.text.replace(/^:/, '').replace(/:$/, '').replace(/^["']|["']$/g, '')
/** The `key: value` pairs among `nodes`, by key. */
const pairs = (nodes: Node[]) => new Map(nodes.filter((p) => p.type === 'pair' && p.childForFieldName('key')).map((p) => [optionKey(p.childForFieldName('key')!), p.childForFieldName('value')!] as const))
/** The pairs of a hash node (`foreign_key: { to_table: :users }`). */
const hashOf = (n: Node | undefined) => (n?.type === 'hash' ? pairs(n.namedChildren) : new Map<string, Node>())
export function argsOf(call: Node): Args {
  const all = (call.childForFieldName('arguments')?.namedChildren ?? []).filter((a) => a.type !== 'comment')
  return { positional: all.filter((a) => a.type !== 'pair' && a.type !== 'hash'), options: pairs([...all, ...all.filter((a) => a.type === 'hash').flatMap((h) => h.namedChildren)]) }
}
const off = (n: Node | undefined) => n?.type === 'false'
const on = (n: Node | undefined) => n?.type === 'true'
const span = (n: Node): [number, number] => [n.startIndex, n.endIndex]

/** Rails' inflector for the common cases only: `owner` is `owners`, `category` is `categories`; an irregular or custom inflection is missed. */
export const plural = (s: string) => (/[^aeiou]y$/.test(s) ? `${s.slice(0, -1)}ies` : /(s|x|z|ch|sh)$/.test(s) ? `${s}es` : `${s}s`)
export const singular = (s: string) => (/(alias|status|bus)es$/.test(s) ? s.slice(0, -2) : /ies$/.test(s) ? `${s.slice(0, -3)}y` : /(ss|us)$/.test(s) ? s : /(sses|xes|zes|ches|shes)$/.test(s) ? s.slice(0, -2) : s.replace(/s$/, ''))

/** Column types Rails knows, as the DDL a PostgreSQL adapter writes for them. */
const TYPES: Record<string, string> = {
  string: 'character varying', text: 'text', integer: 'integer', bigint: 'bigint', smallint: 'smallint', float: 'double precision', decimal: 'numeric', numeric: 'numeric',
  boolean: 'boolean', date: 'date', datetime: 'timestamp', timestamp: 'timestamp', time: 'time', binary: 'bytea', json: 'json', jsonb: 'jsonb', uuid: 'uuid', blob: 'bytea', inet: 'inet', hstore: 'hstore',
}

/** Rails' name for an index: `index_orders_on_a_and_b`. */
const indexName = (table: string, cols: string[]) => `index_${table}_on_${cols.join('_and_')}`
const concurrently = (o: Map<string, Node>) => o.get('algorithm')?.text === ':concurrently'
const unique = (o: Map<string, Node>) => on(o.get('unique'))

/** The index option of a reference (`true` unless `false`, or `{ unique:, algorithm: }`) as an index op, or undefined for none. */
function referenceIndex(table: string, cols: string[], opt: Node | undefined, at: [number, number]): Op | undefined {
  if (off(opt)) return undefined
  const o = hashOf(opt)
  return { op: 'create_index', table, name: name(o.get('name')) ?? indexName(table, cols), columns: cols, ...(unique(o) ? { unique: true } : {}), ...(concurrently(o) ? { concurrent: true } : {}), at }
}

/** The column or columns a type call such as `t.string :a, :b, null: false` or `add_column t, :c, :integer` declares, and the foreign key and index a reference makes. */
function columns(table: string, type: string, cols: string[], opts: Map<string, Node>, at: [number, number], ops: Op[]): void {
  const filled = opts.has('default') && opts.get('default')!.type !== 'nil'
  const primary = on(opts.get('primary_key'))
  const add = (column: string, sql: string) => ops.push({ op: 'add_column', table, column, type: sql, nullable: primary ? false : !off(opts.get('null')), ...(filled ? { default: true } : {}), ...(primary ? { primary_key: true } : {}), at })
  for (const c of cols) {
    if (type !== 'references' && type !== 'belongs_to') { add(c, TYPES[type] ?? type); continue }
    const polymorphic = on(opts.get('polymorphic')), key = opts.get('foreign_key')
    add(`${c}_id`, TYPES[strip(opts.get('type')?.text ?? 'bigint')] ?? 'bigint')
    if (polymorphic) add(`${c}_type`, 'character varying')
    if (key && !polymorphic && !off(key) && key.type !== 'nil') ops.push({ op: 'add_foreign_key', table, columns: [`${c}_id`], ref_table: name(hashOf(key).get('to_table')) ?? plural(c), ref_columns: ['id'], at })
    const index = referenceIndex(table, polymorphic ? [`${c}_type`, `${c}_id`] : [`${c}_id`], opts.get('index'), at)
    if (index) ops.push(index)
  }
}

/** One `t.<method>` call of a `create_table` or `change_table` block. */
function member(table: string, method: string, a: Args, at: [number, number], ops: Op[]): void {
  const p = a.positional, o = a.options
  switch (method) {
    case 'column': { const c = name(p[0]), t = name(p[1]); if (c && t) columns(table, t, [c], o, at, ops); return }
    case 'timestamps': for (const column of ['created_at', 'updated_at']) ops.push({ op: 'add_column', table, column, type: 'timestamp', nullable: false, at }); return
    case 'index': { const cols = names(p[0]); if (cols) ops.push({ op: 'create_index', table, name: name(o.get('name')) ?? indexName(table, cols), columns: cols, ...(unique(o) ? { unique: true } : {}), ...(concurrently(o) ? { concurrent: true } : {}), at }); return }
    case 'remove': for (const c of p.map(name)) if (c) ops.push({ op: 'drop_column', table, column: c, at }); return
    case 'rename': { const from = name(p[0]), to = name(p[1]); if (from && to) ops.push({ op: 'rename_column', table, column: from, to, at }); return }
    default: if (TYPES[method] || method === 'references' || method === 'belongs_to') columns(table, method, p.map(name).filter((x): x is string => !!x), o, at, ops)
  }
}

/** The `t.x` calls of the block a `create_table` or `change_table` call has; `remove` and `rename` are `change_table`'s. */
function block(create: Node, table: string, ops: Op[], change: boolean): void {
  const b = create.childForFieldName('block')
  const param = b?.childForFieldName('parameters')?.namedChildren[0]?.text
  for (const c of b?.descendantsOfType('call') ?? []) {
    const method = c.childForFieldName('method')?.text ?? ''
    if (c.childForFieldName('receiver')?.text !== param || (!change && (method === 'remove' || method === 'rename'))) continue
    member(table, method, argsOf(c), span(c), ops)
  }
}

/** The implicit `id` column Rails gives a table, unless `id: false` or a `primary_key:` names another. */
function implicitKey(table: string, a: Args, at: [number, number], ops: Op[]): void {
  const key = name(a.options.get('primary_key')), id = a.options.get('id')
  if (key) ops.push({ op: 'add_column', table, column: key, type: 'bigint', nullable: false, default: true, primary_key: true, at })
  else if (!off(id)) ops.push({ op: 'add_column', table, column: 'id', type: TYPES[strip(id?.text ?? 'bigint')] ?? 'bigint', nullable: false, default: true, primary_key: true, at })
}

function foreignKey(t: string, a: Args, at: [number, number], ops: Op[]): void {
  const to = name(a.positional[1]), column = name(a.options.get('column')) ?? (to ? `${singular(to)}_id` : undefined), constraint = name(a.options.get('name'))
  if (to && column) ops.push({ op: 'add_foreign_key', table: t, ...(constraint ? { name: constraint } : {}), columns: [column], ref_table: to, ref_columns: [name(a.options.get('primary_key')) ?? 'id'], at })
}

/** Calls of a migration method body, in source order, without a `dir.down` branch of a `reversible` block. */
function statements(root: Node, ops: Op[]): void {
  const inDown = (n: Node) => { for (let p = n.parent; p; p = p.parent) if (p.type === 'call' && p.childForFieldName('method')?.text === 'down' && p.childForFieldName('receiver')) return true; return false }
  for (const c of root.descendantsOfType('call')) {
    // A call on `t` is read with the `create_table` or `change_table` block it sits in.
    if (inDown(c) || c.childForFieldName('receiver')) continue
    const method = c.childForFieldName('method')?.text ?? '', a = argsOf(c), at = span(c), t = name(a.positional[0]), second = name(a.positional[1])
    switch (method) {
      case 'create_table': if (t) { ops.push({ op: 'create_table', table: t, at }); implicitKey(t, a, at, ops); block(c, t, ops, false) } break
      case 'change_table': if (t) block(c, t, ops, true); break
      case 'drop_table': for (const x of a.positional.map(name)) if (x) ops.push({ op: 'drop_table', table: x, at }); break
      case 'rename_table': if (t && second) ops.push({ op: 'rename_table', table: t, to: second, at }); break
      case 'add_column': { const type = name(a.positional[2]); if (t && second && type) columns(t, type, [second], a.options, at, ops); break }
      case 'add_reference': case 'add_belongs_to': if (t && second) columns(t, 'references', [second], a.options, at, ops); break
      case 'add_timestamps': if (t) member(t, 'timestamps', a, at, ops); break
      case 'remove_column': if (t && second) ops.push({ op: 'drop_column', table: t, column: second, at }); break
      case 'remove_columns': if (t) for (const x of a.positional.slice(1).map(name)) if (x) ops.push({ op: 'drop_column', table: t, column: x, at }); break
      case 'remove_reference': case 'remove_belongs_to': if (t && second) ops.push({ op: 'drop_column', table: t, column: `${second}_id`, at }); break
      case 'rename_column': { const to = name(a.positional[2]); if (t && second && to) ops.push({ op: 'rename_column', table: t, column: second, to, at }); break }
      case 'change_column': { const type = name(a.positional[2]); if (t && second && type) ops.push({ op: 'alter_column', table: t, column: second, type: TYPES[type] ?? type, ...(a.options.has('null') ? { nullable: !off(a.options.get('null')) } : {}), at }); break }
      case 'change_column_null': { const v = a.positional[2]; if (t && second && (on(v) || off(v))) ops.push({ op: 'alter_column', table: t, column: second, nullable: on(v), at }); break }
      case 'add_index': { const cols = names(a.positional[1]); if (t && cols) ops.push({ op: 'create_index', table: t, name: name(a.options.get('name')) ?? indexName(t, cols), columns: cols, ...(unique(a.options) ? { unique: true } : {}), ...(concurrently(a.options) ? { concurrent: true } : {}), at }); break }
      case 'remove_index': { const named = name(a.options.get('name')), cols = names(a.options.get('column')) ?? names(a.positional[1]); if (t && (named ?? cols)) ops.push({ op: 'drop_index', table: t, name: named ?? indexName(t, cols!), at }); break }
      case 'add_foreign_key': if (t) foreignKey(t, a, at, ops); break
      case 'remove_foreign_key': { const n = name(a.options.get('name')); if (t && n) ops.push({ op: 'drop_constraint', table: t, name: n, at }); break }
      case 'execute': {
        const node = a.positional[0], content = node?.type === 'string' && !node.namedChildren.some((x) => x.type === 'interpolation' || x.type === 'escape_sequence') ? node.namedChildren.filter((x) => x.type === 'string_content') : []
        if (content.length) { const base = content[0]!.startIndex; ops.push(...sqlOps(content.map((x) => x.text).join('')).map((o) => ({ ...o, at: [base + o.at[0], base + o.at[1]] as [number, number] }))) }
        break
      }
    }
  }
}

/** The changes of a migration class (its `up`, else `change`), or the declarations of `schema.rb`. */
export function railsOps(root: Node, kind: 'migration' | 'schema'): Op[] {
  // The columns, key and index one call makes share its site, and two facts at one start would be one assertion: each takes the next byte of the call, on its first line.
  const used = new Map<number, number>()
  return opsOf(root, kind).map((o) => { const k = used.get(o.at[0]) ?? 0; used.set(o.at[0], k + 1); return k ? { ...o, at: [o.at[0] + k, o.at[1]] as [number, number] } : o })
}

function opsOf(root: Node, kind: 'migration' | 'schema'): Op[] {
  const ops: Op[] = []
  if (kind === 'schema') {
    for (const c of root.descendantsOfType('call')) {
      const method = c.childForFieldName('method')?.text, a = argsOf(c), t = name(a.positional[0])
      if (c.childForFieldName('receiver') || !t) continue
      if (method === 'create_table') { ops.push({ op: 'create_table', table: t, at: span(c) }); implicitKey(t, a, span(c), ops); block(c, t, ops, false) }
      else if (method === 'add_foreign_key') foreignKey(t, a, span(c), ops)
    }
    return ops
  }
  const methods = root.descendantsOfType('method')
  const method = methods.find((m) => m.childForFieldName('name')?.text === 'up') ?? methods.find((m) => m.childForFieldName('name')?.text === 'change')
  if (!method) return ops
  statements(method, ops)
  // `disable_ddl_transaction!` runs the migration outside a transaction, so its backfills share none with its DDL.
  return root.descendantsOfType('call').some((c) => !c.childForFieldName('receiver') && c.childForFieldName('method')?.text === 'disable_ddl_transaction!') ? ops.filter((o) => o.op !== 'backfill') : ops
}
