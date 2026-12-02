// Column sites beyond TypeORM reads (#612, FR4000 to FR4009): what a function loads through Prisma Client and SQLAlchemy, what it writes through
// TypeORM, Prisma and SQLAlchemy (an insert, an update, a property assigned before a save), and the columns of the raw SQL it runs, read by
// `sql-parse.ts`. Sites are found in a function's captured source by pattern, as get_orm_loads finds TypeORM's; the SQL inside them is parsed.
import { parseSql, type SqlColumn } from './sql-parse.js'

export type Orm = 'typeorm' | 'prisma' | 'sqlalchemy' | 'efcore' | 'linq2db'
/** A mapped entity: the columns by the name code uses (`field`) and the name the database has (`column`). */
export type Entity = { id: string; name: string; qualified_name: string; orm: Orm; table: string | null; /** The table mapping rests on a convention or a name match, not a compiler (Entity Framework). */ inferred?: boolean; columns: Array<{ field: string; column: string }>; /** Prisma relation fields: the field name and the model it points to, for a nested `include` or `select` (#612). */ relations?: Map<string, string> }
export type WriteKind = 'insert' | 'update' | 'upsert' | 'save' | 'assign' | 'delete'
export type Found =
  | { kind: 'load'; entity: Entity; call: string; index: number; select: string[] | null; used: string[]; variable?: string; /** Many rows, no bound (#668). */ unbounded?: boolean; /** The receiver is matched by name, not known to be the ORM's client or session (#612). */ inferred?: boolean }
  | { kind: 'write'; entity: Entity; call: string; index: number; write: WriteKind; fields: string[] }
export type RawSql = { api: string; index: number; op: string | null; tables: string[]; columns: SqlColumn[]; resolved: boolean; reason: 'dynamic' | 'unparsed' | null }

/** The text from the opening bracket at `open` to its closing one, or to the end when unbalanced. Quotes are not skipped (shortcut: a bracket inside a string can end it early). */
export function balanced(text: string, open: number): string {
  const pair: Record<string, string> = { '(': ')', '{': '}', '[': ']' }, o = text[open]!, c = pair[o]!
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === o) depth++
    else if (text[i] === c && --depth === 0) return text.slice(open, i + 1)
  }
  return text.slice(open)
}

/** `s` split at the depth-0 commas, outside strings. */
export function splitTop(s: string): string[] {
  const out: string[] = []
  let depth = 0, start = 0, quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = '' }
    else if (c === '"' || c === "'" || c === '`') quote = c
    else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth--
    else if (c === ',' && depth === 0) { out.push(s.slice(start, i)); start = i + 1 }
  }
  out.push(s.slice(start))
  return out.map((p) => p.trim()).filter(Boolean)
}

/** The top-level keys of an object literal `{...}` with their value text; a spread is not a key. */
export function objectProps(literal: string): Map<string, string> {
  const props = new Map<string, string>()
  for (const piece of splitTop(literal.trim().replace(/^\{/, '').replace(/\}$/, ''))) {
    const m = /^(?:['"]?([\w$]+)['"]?)\s*(?::([\s\S]*))?$/.exec(piece)
    if (m) props.set(m[1]!, (m[2] ?? m[1]!).trim())
  }
  return props
}

/** The keys of an object literal, or of every object in an array literal. */
const dataKeys = (value: string): string[] => {
  const v = value.trim()
  return v.startsWith('[') ? [...new Set(splitTop(v.slice(1, -1)).flatMap((o) => [...objectProps(o).keys()]))] : v.startsWith('{') ? [...objectProps(v).keys()] : []
}
const flagged = (value: string | undefined): string[] => (value?.trim().startsWith('{') ? [...objectProps(value).entries()].filter(([, v]) => v === 'true').map(([k]) => k) : [])
const fieldsOf = (e: Entity, names: string[]) => e.columns.filter((c) => names.includes(c.field)).map((c) => c.field)

// ---- Prisma Client: `prisma.user.findMany({ select: { id: true } })`, `tx.order.create({ data: { total } })`.
const PRISMA = /\.\s*(\w+)\s*\.\s*(findMany|findFirstOrThrow|findFirst|findUniqueOrThrow|findUnique|createManyAndReturn|createMany|create|updateMany|update|upsert)\s*\(/g
/** The field names a `where`, `orderBy`, `cursor` or `distinct` value names, through `AND`, `OR`, `NOT` and arrays. Shortcut: a relation filter (`orders: { some: ... }`) names the relation, whose columns are not listed. */
function queryKeys(value: string | undefined): string[] {
  const v = value?.trim() ?? ''
  if (v.startsWith('[')) return splitTop(v.slice(1, -1)).flatMap((x) => (/^['"]\w+['"]$/.test(x) ? [x.slice(1, -1)] : queryKeys(x)))
  return v.startsWith('{') ? [...objectProps(v)].flatMap(([k, x]) => (['AND', 'OR', 'NOT'].includes(k) ? queryKeys(x) : [k])) : []
}
/** The load of `entity` a Prisma `find` argument object makes, and, for each relation its `include` or nested `select` names, the load of the model that relation points to. */
function prismaLoads(entity: Entity, props: Map<string, string>, call: string, index: number, byModel: Map<string, Entity>, inferred: boolean, depth = 0): Found[] {
  const object = (v: string | undefined) => (v?.trim().startsWith('{') ? objectProps(v) : null)
  const selected = object(props.get('select')), included = object(props.get('include')), omitted = flagged(props.get('omit'))
  // No `select` reads every scalar field, less those an `omit` leaves out.
  const select = selected ? fieldsOf(entity, [...selected].filter(([, v]) => v === 'true').map(([k]) => k)) : omitted.length ? entity.columns.map((c) => c.field).filter((f) => !omitted.includes(f)) : null
  const used = fieldsOf(entity, ['where', 'orderBy', 'cursor', 'distinct'].flatMap((k) => queryKeys(props.get(k))))
  // A `select` that is not an object literal is a variable: what it names is not known, so the load reads as whole and inferred.
  const guess = inferred || (props.has('select') && !selected)
  const out: Found[] = [{ kind: 'load', entity, call, index, select, used, unbounded: depth === 0 && call === 'findMany' && !props.has('take'), ...(guess ? { inferred: true } : {}) }]
  for (const [relation, value] of [...(selected ?? []), ...(included ?? [])]) {
    const target = byModel.get(entity.relations?.get(relation) ?? '')
    if (target && value !== 'false' && depth < 4) out.push(...prismaLoads(target, object(value) ?? new Map(), `${call}.${relation}`, index, byModel, inferred, depth + 1))
  }
  return out
}
export function prismaFound(text: string, byAccessor: Map<string, Entity>, certain = true): Found[] {
  const out: Found[] = [], byModel = new Map([...byAccessor.values()].map((e) => [e.name, e]))
  for (const m of text.matchAll(PRISMA)) {
    const entity = byAccessor.get(m[1]!)
    if (!entity) continue
    const call = m[2]!, args = balanced(text, m.index + m[0].length - 1).slice(1, -1).trim()
    const props = args.startsWith('{') ? objectProps(args) : new Map<string, string>()
    if (call.startsWith('find')) out.push(...prismaLoads(entity, props, call, m.index, byModel, !certain))
    else {
      const create = call.startsWith('create') || call === 'upsert', update = call.startsWith('update') || call === 'upsert'
      const fields = fieldsOf(entity, call === 'upsert' ? [...dataKeys(props.get('create') ?? ''), ...dataKeys(props.get('update') ?? '')] : dataKeys(props.get('data') ?? ''))
      out.push({ kind: 'write', entity, call, index: m.index, write: create && update ? 'upsert' : create ? 'insert' : 'update', fields })
    }
  }
  return out
}

// ---- TypeORM writes: `repo.save({ name })`, `repo.update(id, { name })`, `manager.insert(E, { name })`, `.update(E).set({ name })`.
const TYPEORM_WRITE = /(?:\b(\w+)|getRepository\(\s*(\w+)\s*\))\s*\.\s*(save|insert|update|upsert)\s*\(/g
const BUILDER_UPDATE = /\.\s*update\(\s*(\w+)\s*\)/g, BUILDER_INSERT = /\.\s*insert\(\s*\)\s*\.\s*into\(\s*(\w+)\s*\)/g
export function typeormWriteFound(text: string, byName: Map<string, Entity>, repos: Map<string, string>): Found[] {
  const out: Found[] = []
  const literal = (args: string[]) => args.reverse().find((a) => a.startsWith('{') || a.startsWith('['))
  for (const m of text.matchAll(TYPEORM_WRITE)) {
    const args = splitTop(balanced(text, m.index + m[0].length - 1).slice(1, -1))
    const entity = byName.get(m[2] ?? repos.get(m[1] ?? '') ?? (/^[A-Z]\w*$/.test(args[0] ?? '') ? args[0]! : ''))
    const value = literal([...args])
    if (!entity || !value) continue
    const call = m[3]!
    out.push({ kind: 'write', entity, call, index: m.index, write: call === 'save' ? 'save' : (call as WriteKind), fields: fieldsOf(entity, dataKeys(value)) })
  }
  for (const [re, verb, write] of [[BUILDER_UPDATE, 'set', 'update'], [BUILDER_INSERT, 'values', 'insert']] as const) {
    for (const m of text.matchAll(re)) {
      const entity = byName.get(m[1]!)
      const rest = text.slice(m.index + m[0].length), end = rest.search(/;|\n\s*\n/)
      const set = new RegExp(`\\.\\s*${verb}\\s*\\(`).exec(end < 0 ? rest : rest.slice(0, end))
      if (!entity || !set) continue
      out.push({ kind: 'write', entity, call: `${write === 'update' ? 'update' : 'insert'}().${verb}`, index: m.index, write, fields: fieldsOf(entity, dataKeys(balanced(rest, set.index + set[0].length - 1).slice(1, -1))) })
    }
  }
  return out
}

// ---- SQLAlchemy: `session.query(Order.id)`, `select(Order)`, `session.get(Order, 1)`, `insert(Order).values(kind=...)`, `Order(kind=...)`, `order.kind = ...`.
const SAVE = /\.(?:add|add_all|merge|commit|flush|bulk_save_objects)\s*\(/
const pyKeys = (args: string): string[] =>
  splitTop(args).flatMap((a) => {
    if (a.startsWith('[')) return pyKeys(a.slice(1, -1))
    if (a.startsWith('{')) return splitTop(a.slice(1, -1)).flatMap((p) => { const k = /^(?:\w+\.(\w+)|['"](\w+)['"])\s*:/.exec(p); return k ? [k[1] ?? k[2]!] : [] })
    const k = /^(\w+)\s*=(?!=)/.exec(a)
    return k ? [k[1]!] : []
  })
/** The `.method(args)` calls chained from `pos`, even across lines. */
function chainFrom(text: string, pos: number): { calls: Array<[string, string]>; end: number } {
  const calls: Array<[string, string]> = []
  const re = /\s*\.\s*(\w+)\s*\(/y
  for (;;) {
    re.lastIndex = pos
    const m = re.exec(text)
    if (!m) return { calls, end: pos }
    const open = m.index + m[0].length - 1, args = balanced(text, open)
    calls.push([m[1]!, args.slice(1, -1)])
    pos = open + args.length
  }
}
export function sqlalchemyFound(text: string, byName: Map<string, Entity>, certain = true): Found[] {
  const out: Found[] = [], saves = SAVE.test(text), bound = new Map<string, Entity>()
  const variableBefore = (index: number) => {
    const statement = text.slice(0, index).replace(/(?<![\w$])(?:[\w$]+\s*\.\s*)*(?:(?:scalars|execute|scalar)\(\s*)?[\w$]*$/, '')
    const m = /(?:\b(\w+)\s*=|for\s+(\w+)\s+in)\s*$/.exec(statement)
    return m?.[1] ?? m?.[2]
  }
  const column = (e: Entity, name: string) => e.columns.some((c) => c.field === name)
  const read = (entity: Entity, call: string, index: number, end: number, select: string[] | null) => {
    const { calls, end: chainEnd } = chainFrom(text, end)
    const update = calls.find(([n]) => n === 'update')
    if (update) { out.push({ kind: 'write', entity, call: `${call}().update`, index, write: 'update', fields: fieldsOf(entity, pyKeys(update[1])) }); return }
    if (calls.some(([n]) => n === 'delete')) return
    const used = new Set<string>()
    // `.options(...)` chooses what is loaded, not what the query filters on.
    for (const [n, a] of calls.filter(([n]) => n !== 'options')) {
      for (const u of a.matchAll(new RegExp(`\\b${entity.name}\\.(\\w+)`, 'g'))) used.add(u[1]!)
      if (n === 'filter_by') pyKeys(a).forEach((k) => used.add(k))
    }
    // `.options(load_only(Order.kind, "note"))` narrows the load to those columns and `defer(Order.note)` leaves one out. Shortcut: SQLAlchemy always loads the primary key, which is not added here; an `options=` keyword of `session.get` is not seen.
    const option = (name: string) => calls.flatMap(([n, a]) => (n === 'options' ? [...a.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))].flatMap((o) => splitTop(balanced(a, o.index + o[0].length - 1).slice(1, -1)).flatMap((x) => { const r = /^(?:(\w+)\.(\w+)|['"](\w+)['"])$/.exec(x); const col = r && (r[3] ?? (r[1] === entity.name ? r[2] : undefined)); return col ? [col] : [] })) : []))
    const only = option('load_only'), deferred = option('defer')
    if (select === null && only.length) select = fieldsOf(entity, only)
    else if (select === null && deferred.length) select = entity.columns.map((c) => c.field).filter((f) => !deferred.includes(f))
    const variable = variableBefore(index)
    if (variable) bound.set(variable, entity)
    // Many rows and no bound (#668): `.all()` without `.limit(...)`, also through `session.scalars(select(E)).all()`. Shortcut: a bare iteration of the query is not seen.
    const tail = [...calls]
    for (let pos = chainEnd, close: RegExpExecArray | null; (close = /^\s*\)/.exec(text.slice(pos))) && tail.length < 50;) { const more = chainFrom(text, pos + close[0].length); tail.push(...more.calls); pos = more.end }
    const unbounded = tail.some(([n]) => n === 'all') && !tail.some(([n]) => n === 'limit' || n === 'slice')
    out.push({ kind: 'load', entity, call, index, select, used: fieldsOf(entity, [...used]), variable, unbounded, ...(certain ? {} : { inferred: true }) })
  }
  for (const m of text.matchAll(/\b(query|select)\s*\(/g)) {
    const open = m.index + m[0].length - 1, args = balanced(text, open)
    // Each mapped class the arguments name: a bare class reads every column of it, `Model.col` (also inside `func.count(Model.col)` or `.label(...)`) reads that column, and any other attribute (a relationship) reads the whole class.
    const named = new Map<Entity, { whole: boolean; attrs: string[] }>()
    const of = (e: Entity) => named.get(e) ?? named.set(e, { whole: false, attrs: [] }).get(e)!
    for (const part of splitTop(args.slice(1, -1))) {
      const bare = byName.get(/^\w+$/.test(part) ? part : '')
      if (bare) { of(bare).whole = true; continue }
      for (const r of part.matchAll(/\b(\w+)\.(\w+)\b(?!\s*\()/g)) {
        const e = byName.get(r[1]!)
        if (!e) continue
        if (column(e, r[2]!)) of(e).attrs.push(r[2]!)
        else of(e).whole = true
      }
    }
    for (const [entity, n] of named) read(entity, m[1]!, m.index, open + args.length, n.whole ? null : fieldsOf(entity, n.attrs))
  }
  for (const m of text.matchAll(/\.get\(\s*(\w+)\s*,/g)) { const e = byName.get(m[1]!); if (e) read(e, 'get', m.index, m.index + m[0].length, null) }
  for (const m of text.matchAll(/\b(\w+)\.query\b(?!\s*\()/g)) { const e = byName.get(m[1]!); if (e) read(e, 'query', m.index, m.index + m[0].length, null) }
  for (const m of text.matchAll(/\b(insert|update)\s*\(\s*(\w+)\s*\)/g)) {
    const entity = byName.get(m[2]!), values = entity && chainFrom(text, m.index + m[0].length).calls.find(([n]) => n === 'values')
    if (entity && values) out.push({ kind: 'write', entity, call: `${m[1]}().values`, index: m.index, write: m[1] as WriteKind, fields: fieldsOf(entity, pyKeys(values[1])) })
  }
  for (const m of text.matchAll(/\b(\w+)\s*\(/g)) {
    const entity = byName.get(m[1]!)
    if (!entity || /(?:\.|\bclass\s+|\bdef\s+)$/.test(text.slice(0, m.index))) continue
    const variable = variableBefore(m.index)
    if (variable) bound.set(variable, entity)
    if (saves) out.push({ kind: 'write', entity, call: m[1]!, index: m.index, write: 'insert', fields: fieldsOf(entity, pyKeys(balanced(text, m.index + m[0].length - 1).slice(1, -1))) })
  }
  if (saves) {
    for (const [variable, entity] of new Map([...bound].filter(([v]) => v))) {
      const hits = [...text.matchAll(new RegExp(`\\b${variable}\\.(\\w+)\\s*=(?!=)`, 'g'))].filter((h) => column(entity, h[1]!))
      if (hits.length) out.push({ kind: 'write', entity, call: variable, index: hits[0]!.index, write: 'assign', fields: [...new Set(hits.map((h) => h[1]!))] })
    }
  }
  return out
}

// ---- Raw SQL: the statement text is read from the call, then parsed. Text assembled at run time is counted as unresolved, never guessed.
/** A JavaScript string or template literal at `open`; `dynamic` when it concatenates or, unless `tagged`, interpolates. */
function tsLiteral(text: string, open: number, tagged: boolean): { sql: string; dynamic: boolean } | null {
  let i = open
  while (/\s/.test(text[i] ?? '')) i++
  const q = text[i]
  if (q !== "'" && q !== '"' && q !== '`') return null
  let sql = '', dynamic = false
  for (i++; i < text.length && text[i] !== q; i++) {
    if (text[i] === '\\') { sql += text[++i] ?? ''; continue }
    if (q === '`' && text[i] === '$' && text[i + 1] === '{') { dynamic ||= !tagged; i += balanced(text, i + 1).length; sql += '?'; continue }
    sql += text[i]
  }
  return { sql, dynamic: dynamic || !/^\s*[,)]/.test(text.slice(i + 1)) && !tagged }
}
/** A Python string literal (or adjacent ones) at `open`; `dynamic` for an f-string with a field, `%`, `+` or `.format`. */
function pyLiteral(text: string, open: number): { sql: string; dynamic: boolean } | null {
  let i = open, sql = '', dynamic = false, found = false
  for (;;) {
    while (/\s/.test(text[i] ?? '')) i++
    const m = /^([rRbBuUfF]{0,2})("""|'''|"|')/.exec(text.slice(i, i + 5))
    if (!m) break
    found = true
    const prefix = m[1]!.toLowerCase(), quote = m[2]!, body = i + m[0].length, end = text.indexOf(quote, body)
    const chunk = text.slice(body, end < 0 ? text.length : end)
    dynamic ||= prefix.includes('f') && /(?<!\{)\{(?!\{)/.test(chunk)
    sql += chunk
    i = (end < 0 ? text.length : end) + quote.length
  }
  return found ? { sql, dynamic: dynamic || /^\s*(?:%|\+|\.\s*format\b)/.test(text.slice(i)) } : null
}
function raw(api: string, index: number, lit: { sql: string; dynamic: boolean } | null): RawSql {
  const none = { api, index, op: null, tables: [], columns: [], resolved: false }
  if (!lit || lit.dynamic) return { ...none, reason: 'dynamic' }
  try {
    const s = parseSql(lit.sql)
    return { api, index, op: s.op, tables: s.tables, columns: s.columns, resolved: true, reason: null }
  } catch { return { ...none, reason: 'unparsed' } }
}
const SQL_START = /^\s*(?:select|insert|update|delete|with)\b/i

/** Raw SQL in TypeScript: Prisma `$queryRaw` and `Prisma.sql` templates, the `Unsafe` calls, and TypeORM `query(`. */
export function tsRawFound(text: string, whole: string): RawSql[] {
  const out: RawSql[] = []
  for (const m of text.matchAll(/(?:\$(?:queryRaw|executeRaw)|\bPrisma\s*\.\s*sql)\s*`/g)) out.push(raw('prisma.sql', m.index, tsLiteral(text, m.index + m[0].length - 1, true)))
  for (const m of text.matchAll(/\$(?:queryRaw|executeRaw)Unsafe\s*\(/g)) out.push(raw('prisma.unsafe', m.index, tsLiteral(text, m.index + m[0].length, false)))
  const typeorm = /from\s+['"]typeorm['"]/.test(whole)
  for (const m of text.matchAll(/\.\s*query\s*\(/g)) {
    const lit = tsLiteral(text, m.index + m[0].length, false)
    if (typeorm || (lit && SQL_START.test(lit.sql))) out.push(raw('typeorm.query', m.index, lit))
  }
  return out
}
/** Raw SQL in Python: `text(...)`, `exec_driver_sql(...)` and `execute("...")`. */
export function pyRawFound(text: string): RawSql[] {
  const out: RawSql[] = []
  for (const m of text.matchAll(/\b(?:text|exec_driver_sql)\s*\(/g)) out.push(raw('sqlalchemy.text', m.index, pyLiteral(text, m.index + m[0].length)))
  for (const m of text.matchAll(/\.\s*execute(?:many)?\s*\(/g)) {
    const lit = pyLiteral(text, m.index + m[0].length)
    if (lit) out.push(raw('execute', m.index, lit))
  }
  return out
}
