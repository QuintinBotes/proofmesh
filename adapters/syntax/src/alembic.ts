// Alembic migrations (#609): the `op` calls of a revision file's `upgrade()`, read as the changes the SQL reader's `Op` describes. A revision file is a
// module that assigns `revision` and `down_revision` at its top level; `downgrade()` is not read. Nothing runs: an argument that is not a string
// literal (or a list of them) makes its call be skipped, and `op.execute` of a literal is read as SQL.
import type { Node } from 'web-tree-sitter'
import { sqlOps, type Op } from './schema.js'

const literal = (n: Node | undefined): string | undefined => {
  if (n?.type === 'string' && !n.namedChildren.some((c) => c.type === 'interpolation')) return n.namedChildren.filter((c) => c.type === 'string_content').map((c) => c.text).join('')
  return undefined
}
const strings = (n: Node | undefined): string[] | undefined => {
  if (n?.type === 'list' || n?.type === 'tuple') { const all = n.namedChildren.map(literal); return all.every((x) => x !== undefined) ? (all as string[]) : undefined }
  const one = literal(n)
  return one === undefined ? undefined : [one]
}
/** The text of a type expression without the module it is imported through: `sa.String(length=50)` is `String(length=50)`. */
const typeText = (n: Node) => n.text.replace(/\s+/g, ' ').replace(/\b(sa|sqlalchemy|postgresql|mysql|sqlite|mssql)\./g, '')
const calleeOf = (call: Node) => { const f = call.childForFieldName('function'); return f?.type === 'attribute' ? { object: f.childForFieldName('object')?.text ?? '', name: f.childForFieldName('attribute')!.text } : { object: '', name: f?.text ?? '' } }
const callNode = (n: Node | string | undefined) => (typeof n === 'object' && n.type === 'call' ? n : undefined)
const isTrue = (n: Node | undefined) => n?.text === 'True'

type Arg = Node | string
type Args = { positional: Arg[]; keyword: Map<string, Node> }
function argsOf(call: Node, prefix: Arg[] = []): Args {
  const positional: Arg[] = [...prefix], keyword = new Map<string, Node>()
  for (const a of call.childForFieldName('arguments')?.namedChildren ?? []) {
    if (a.type === 'comment') continue
    if (a.type === 'keyword_argument') keyword.set(a.childForFieldName('name')!.text, a.childForFieldName('value')!)
    else positional.push(a)
  }
  return { positional, keyword }
}
const str = (a: Arg | undefined) => (typeof a === 'string' ? a : literal(a))
const strs = (a: Arg | undefined) => (typeof a === 'string' ? [a] : strings(a))
const named = (args: Args, i: number, name: string) => args.keyword.get(name) ?? args.positional[i]

/** Position of the table argument of `op.X(...)`, which a `batch_alter_table` block supplies. */
const TABLE_AT: Record<string, number> = { add_column: 0, drop_column: 0, alter_column: 0, create_index: 1, drop_index: 1, create_foreign_key: 1, drop_constraint: 1, create_unique_constraint: 1, create_primary_key: 1 }

/** Each op cites its own node: two facts at one start would be one assertion. */
const span = (n: Node): [number, number] => [n.startIndex, n.endIndex]

function column(table: string, node: Node, ops: Op[]): void {
  const call = callNode(node)
  if (!call || calleeOf(call).name !== 'Column') return
  const args = argsOf(call), name = str(args.positional[0])
  if (!name) return
  const typeNode = args.positional.slice(1).find((a): a is Node => typeof a !== 'string' && !(a.type === 'call' && /^(ForeignKey|Identity|Computed|Sequence|CheckConstraint|Index)$/.test(calleeOf(a).name)))
  const reference = args.positional.slice(1).map(callNode).find((c) => c && calleeOf(c).name === 'ForeignKey')
  const primary = isTrue(args.keyword.get('primary_key'))
  const filled = args.keyword.has('server_default') || isTrue(args.keyword.get('autoincrement')) || args.positional.slice(1).some((a) => { const c = callNode(a); return !!c && /^(Identity|Sequence|Computed)$/.test(calleeOf(c).name) })
  ops.push({ op: 'add_column', table, column: name, type: typeNode ? typeText(typeNode) : '', nullable: args.keyword.has('nullable') ? isTrue(args.keyword.get('nullable')) : !primary, ...(filled ? { default: true } : {}), ...(primary ? { primary_key: true } : {}), at: span(call) })
  const target = reference && str(argsOf(reference).positional[0])
  if (target) { const [t, c] = splitReference(target); ops.push({ op: 'add_foreign_key', table, columns: [name], ref_table: t, ref_columns: c ? [c] : [], at: span(reference!) }) }
  if (isTrue(args.keyword.get('unique'))) ops.push({ op: 'create_index', table, name: `${table.split('.').at(-1)}_${name}_key`, columns: [name], unique: true, at: span(args.keyword.get('unique')!) })
}

/** `orders.id` is table `orders`, column `id`; `sales.orders.id` is table `sales.orders`. */
const splitReference = (ref: string): [string, string | undefined] => { const i = ref.lastIndexOf('.'); return i < 0 ? [ref, undefined] : [ref.slice(0, i), ref.slice(i + 1)] }

function operation(name: string, args: Args, at: [number, number], ops: Op[]): void {
  const schema = str(args.keyword.get('schema')), qualified = (t: string) => (schema ? `${schema}.${t}` : t)
  switch (name) {
    case 'create_table': {
      const table = str(args.positional[0])
      if (!table) return
      const t = qualified(table)
      ops.push({ op: 'create_table', table: t, at })
      for (const item of args.positional.slice(1)) {
        const call = typeof item === 'string' ? undefined : callNode(item)
        if (!call) continue
        const callee = calleeOf(call).name, inner = argsOf(call), cols = inner.positional.map(str).filter((x): x is string => x !== undefined)
        const constraint = str(inner.keyword.get('name'))
        if (callee === 'Column') column(t, call, ops)
        else if (callee === 'PrimaryKeyConstraint') ops.push({ op: 'add_primary_key', table: t, ...(constraint ? { name: constraint } : {}), columns: cols, at: span(call) })
        else if (callee === 'UniqueConstraint') ops.push({ op: 'create_index', table: t, name: constraint ?? `${table}_${cols.join('_')}_key`, columns: cols, unique: true, at: span(call) })
        else if (callee === 'Index') ops.push({ op: 'create_index', table: t, name: str(inner.positional[0]) ?? `${table}_idx`, columns: inner.positional.slice(1).map(str).filter((x): x is string => x !== undefined), at: span(call) })
        else if (callee === 'ForeignKeyConstraint') {
          const local = strs(inner.positional[0]), remote = strs(inner.positional[1])
          if (local && remote?.[0]) ops.push({ op: 'add_foreign_key', table: t, ...(constraint ? { name: constraint } : {}), columns: local, ref_table: splitReference(remote[0])[0], ref_columns: remote.map((r) => splitReference(r)[1]).filter((x): x is string => !!x), at: span(call) })
        }
      }
      return
    }
    case 'drop_table': { const t = str(args.positional[0]); if (t) ops.push({ op: 'drop_table', table: qualified(t), at }); return }
    case 'rename_table': { const from = str(args.positional[0]), to = str(named(args, 1, 'new_table_name')); if (from && to) ops.push({ op: 'rename_table', table: qualified(from), to, at }); return }
    case 'add_column': { const t = str(args.positional[0]), c = args.positional[1]; if (t && typeof c !== 'string' && c) column(qualified(t), c, ops); return }
    case 'drop_column': { const t = str(args.positional[0]), c = str(args.positional[1]); if (t && c) ops.push({ op: 'drop_column', table: qualified(t), column: c, at }); return }
    case 'alter_column': {
      const t = str(args.positional[0]), c = str(args.positional[1])
      if (!t || !c) return
      const renamed = str(args.keyword.get('new_column_name')), type = args.keyword.get('type_'), nullable = args.keyword.get('nullable')
      if (renamed || type || nullable) ops.push({ op: 'alter_column', table: qualified(t), column: c, ...(renamed ? { to: renamed } : {}), ...(type ? { type: typeText(type) } : {}), ...(nullable ? { nullable: isTrue(nullable) } : {}), at })
      return
    }
    case 'create_index': {
      const index = str(args.positional[0]), t = str(named(args, 1, 'table_name')), cols = strs(named(args, 2, 'columns'))
      if (index && t && cols) ops.push({ op: 'create_index', table: qualified(t), name: index, columns: cols, ...(isTrue(args.keyword.get('unique')) ? { unique: true } : {}), ...(isTrue(args.keyword.get('postgresql_concurrently')) ? { concurrent: true } : {}), at })
      return
    }
    case 'drop_index': { const index = str(args.positional[0]), t = str(named(args, 1, 'table_name')); if (index) ops.push({ op: 'drop_index', table: t ? qualified(t) : '', name: index, at }); return }
    case 'create_unique_constraint': {
      const constraint = str(args.positional[0]), t = str(named(args, 1, 'table_name')), cols = strs(named(args, 2, 'columns'))
      if (t && cols) ops.push({ op: 'create_index', table: qualified(t), name: constraint ?? `${t}_${cols.join('_')}_key`, columns: cols, unique: true, at })
      return
    }
    case 'create_primary_key': {
      const constraint = str(args.positional[0]), t = str(named(args, 1, 'table_name')), cols = strs(named(args, 2, 'columns'))
      if (t && cols) ops.push({ op: 'add_primary_key', table: qualified(t), ...(constraint ? { name: constraint } : {}), columns: cols, at })
      return
    }
    case 'create_foreign_key': {
      const constraint = str(args.positional[0]), t = str(named(args, 1, 'source_table')), referent = str(named(args, 2, 'referent_table')), local = strs(named(args, 3, 'local_cols')), remote = strs(named(args, 4, 'remote_cols'))
      if (t && referent && local) ops.push({ op: 'add_foreign_key', table: qualified(t), ...(constraint ? { name: constraint } : {}), columns: local, ref_table: referent, ref_columns: remote ?? [], at })
      return
    }
    case 'drop_constraint': { const constraint = str(args.positional[0]), t = str(named(args, 1, 'table_name')); if (constraint && t) ops.push({ op: 'drop_constraint', table: qualified(t), name: constraint, at }); return }
    case 'execute': {
      // The statements are cited where they sit in the string, so each keeps its own line.
      const node = args.positional[0], content = typeof node === 'object' ? node.namedChildren.filter((c) => c.type === 'string_content') : []
      if (typeof node === 'object' && node.type === 'string' && content.length && !node.namedChildren.some((c) => c.type === 'interpolation' || c.type === 'escape_sequence')) {
        const base = content[0]!.startIndex
        ops.push(...sqlOps(content.map((c) => c.text).join('')).map((o) => ({ ...o, at: [base + o.at[0], base + o.at[1]] as [number, number] })))
      }
      return
    }
  }
}

/** A revision file's ids and the changes its `upgrade()` makes, or undefined when the file is no revision. */
export function alembicFacts(root: Node): { revision: string; down: string; ops: Op[] } | undefined {
  let revision: string | undefined, down: string | undefined
  for (const s of root.namedChildren) {
    const a = s.type === 'expression_statement' ? s.namedChildren[0] : undefined
    if (a?.type !== 'assignment') continue
    const left = a.childForFieldName('left')?.text, right = a.childForFieldName('right')
    if (left === 'revision') revision = literal(right ?? undefined)
    else if (left === 'down_revision') down = right?.type === 'none' ? '' : (strings(right ?? undefined) ?? []).join(',')
  }
  const upgrade = root.namedChildren.find((n) => n.type === 'function_definition' && n.childForFieldName('name')?.text === 'upgrade')
  if (revision === undefined || down === undefined || !upgrade) return undefined
  // `with op.batch_alter_table("t") as batch_op:` names the table of the calls made on batch_op.
  const batches = new Map<string, string>()
  for (const item of upgrade.descendantsOfType('with_item')) {
    const m = /^op\.batch_alter_table\(\s*['"]([^'"]+)['"][\s\S]*\)\s+as\s+(\w+)$/.exec(item.text)
    if (m) batches.set(m[2]!, m[1]!)
  }
  const ops: Op[] = []
  for (const call of upgrade.descendantsOfType('call')) {
    // A call nested in another op's arguments (a Column) is read by that op; only a statement's own call is an op.
    if (call.parent?.type !== 'expression_statement') continue
    const { object, name } = calleeOf(call), at: [number, number] = [call.startIndex, call.endIndex]
    if (object === 'op') operation(name, argsOf(call), at, ops)
    else if (batches.has(object) && TABLE_AT[name] !== undefined) {
      const args = argsOf(call)
      args.positional.splice(TABLE_AT[name]!, 0, batches.get(object)!)
      operation(name, args, at, ops)
    }
  }
  return { revision, down, ops }
}
