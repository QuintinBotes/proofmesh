// A SQL statement parsed into the columns it reads and writes (#612). A tokenizer and a recursive-descent parser for select (joins, subqueries,
// set operations), insert (with on conflict), update, delete and WITH, not a pattern: an alias, a derived table, a CTE and a correlated
// subquery are resolved against their own scope. Anything else throws, and the caller counts the statement as unresolved.
export type SqlColumn = { table: string | null; column: string; access: 'read' | 'write' }
export type SqlShape = { op: string; tables: string[]; columns: SqlColumn[] }
type Tok = { k: 'word' | 'id' | 'str' | 'num' | 'param' | 'p'; v: string }
type Ref = { parts: string[]; table?: string; access: 'read' | 'write' }
type Scope = { aliases: Map<string, string | null>; real: string[] }

const TOKEN = /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|('(?:[^']|'')*')|("(?:[^"]|"")*"|`[^`]*`)|(\d+(?:\.\d+)?)|(\$\d+|\?|:[A-Za-z_]\w*|%\(\w+\)s|%s|@\w+)|([A-Za-z_][\w$]*)|(::|<>|<=|>=|!=|\|\||[\s\S])/gy
const KW = new Set('select from where and or not in is null as on join inner left right outer full cross natural using group by order having limit offset distinct union all intersect except insert into values update set delete returning with recursive case when then else end like ilike between exists asc desc true false any some for only default conflict do nothing lateral over partition escape similar interval collate current_date current_time current_timestamp window materialized'.split(' '))
const SETOPS = new Set(['union', 'intersect', 'except'])
const JOINS = new Set(['join', 'left', 'right', 'inner', 'full', 'outer', 'cross', 'natural', 'lateral'])
const CLAUSES = new Set([...JOINS, ...SETOPS, 'where', 'group', 'order', 'having', 'limit', 'offset', 'returning', 'window', 'on', 'set', 'using'])

function tokenize(sql: string): Tok[] {
  const out: Tok[] = []
  TOKEN.lastIndex = 0
  for (let m = TOKEN.exec(sql); m; m = TOKEN.exec(sql)) {
    if (m[1]) out.push({ k: 'str', v: m[1] })
    else if (m[2]) out.push({ k: 'id', v: m[2].slice(1, -1).replace(/""/g, '"') })
    else if (m[3]) out.push({ k: 'num', v: m[3] })
    else if (m[4]) out.push({ k: 'param', v: m[4] })
    else if (m[5]) out.push({ k: 'word', v: m[5].toLowerCase() })
    else if (m[6]) out.push({ k: 'p', v: m[6] })
  }
  return out
}

export function parseSql(sql: string): SqlShape {
  const toks = tokenize(sql)
  let i = 0, op = ''
  const columns = new Map<string, SqlColumn>(), tables = new Set<string>(), ctes = new Set<string>()
  const fail = (why: string): never => { throw new Error(`sql: ${why} at token ${i}`) }
  const peek = (o = 0) => toks[i + o]
  const isP = (t: Tok | undefined, v: string) => t?.k === 'p' && t.v === v
  const isW = (t: Tok | undefined, ...v: string[]) => t?.k === 'word' && v.includes(t.v)
  const eatW = (...v: string[]) => (isW(peek(), ...v) ? (i++, true) : false)
  const eatP = (v: string) => (isP(peek(), v) ? (i++, true) : false)
  const expectP = (v: string) => { if (!eatP(v)) fail(`expected ${v}`) }
  const expectW = (v: string) => { if (!eatW(v)) fail(`expected ${v}`) }
  const name = (): string => { const t = peek(); if (!t || (t.k !== 'id' && !(t.k === 'word' && !KW.has(t.v)))) return fail('expected a name'); i++; return t.v }
  const chain = (): string[] => { const parts = [name()]; while (eatP('.')) parts.push(name()); return parts }
  const skipParens = () => { expectP('('); for (let d = 1; d > 0; i++) { const t = peek(); if (!t) fail('unbalanced'); if (isP(t, '(')) d++; else if (isP(t, ')')) d-- } }
  const add = (table: string | null, column: string, access: SqlColumn['access']) => columns.set(`${table}|${column}|${access}`, { table, column, access })

  /** Column references in an expression up to a depth-0 stop word, `)`, `;` or, when asked, a comma. Select-list aliases go in `aliases`. */
  function expr(stop: Set<string>, comma = false, aliases?: Set<string>): Ref[] {
    const refs: Ref[] = []
    for (let t = peek(); t; t = peek()) {
      const prev = toks[i - 1]
      if (t.k === 'p') {
        if (t.v === ')' || t.v === ';' || (t.v === ',' && comma)) break
        i++
        if (t.v === '(') { refs.push(...(isW(peek(), 'select', 'with') ? body() : expr(new Set())) ); expectP(')') }
        else if (t.v === '::') { i++; if (isP(peek(), '(')) skipParens() }
        else if (t.v === '*' && aliases && (isP(prev, ',') || isW(prev, 'select', 'distinct'))) refs.push({ parts: ['*'], access: 'read' })
        continue
      }
      if (t.k === 'word') {
        if (stop.has(t.v) && !(JOINS.has(t.v) && isP(peek(1), '('))) break
        if (t.v === 'as') { i++; const a = peek(); i++; if (a && aliases && (a.k === 'word' || a.k === 'id')) aliases.add(a.v); continue }
        if (KW.has(t.v)) { i++; continue }
      }
      if (t.k === 'word' || t.k === 'id') {
        // An implicit alias: a name straight after a value in the select list.
        if (aliases && prev && (prev.k === 'id' || prev.k === 'str' || prev.k === 'num' || isP(prev, ')') || isW(prev, 'end') || (prev.k === 'word' && !KW.has(prev.v)))) { aliases.add(t.v); i++; continue }
        i++
        const parts = [t.v]
        while (isP(peek(), '.')) { i++; const n = peek(); if (!n) fail('name'); i++; parts.push(n!.v); if (isP(n, '*')) break }
        if (isP(peek(), '(') || (parts.length === 1 && peek()?.k === 'str')) continue
        refs.push({ parts, access: 'read' })
        continue
      }
      i++
    }
    return refs
  }

  /** A table, derived table or function in a from clause, registered in the scope under its alias. */
  function tableRef(scope: Scope, refs: Ref[]): void {
    eatW('lateral'); eatW('only')
    const alias = (fallback: string | null): string | null => {
      eatW('as')
      const t = peek(), a = t && (t.k === 'id' || (t.k === 'word' && !KW.has(t.v))) ? (i++, t.v) : fallback
      if (isP(peek(), '(')) skipParens()
      return a
    }
    if (eatP('(')) {
      if (isW(peek(), 'select', 'with')) { refs.push(...body()); expectP(')'); const a = alias(null); if (a) scope.aliases.set(a, null) }
      else { from(scope, refs); expectP(')') }
      return
    }
    const parts = chain()
    if (isP(peek(), '(')) { skipParens(); const a = alias(null); if (a) scope.aliases.set(a, null); return }
    const table = parts.join('.'), a = alias(parts[parts.length - 1]!)!
    if (ctes.has(table)) { scope.aliases.set(a, null); return }
    scope.aliases.set(a, table); scope.aliases.set(table, table); scope.real.push(table); tables.add(table)
  }
  function from(scope: Scope, refs: Ref[]): void {
    do {
      tableRef(scope, refs)
      while (isW(peek(), ...JOINS)) {
        while (!eatW('join')) { if (!isW(peek(), ...JOINS)) fail('join'); i++ }
        tableRef(scope, refs)
        if (eatW('on')) refs.push(...expr(CLAUSES))
        else if (eatW('using')) { expectP('('); do refs.push({ parts: [name()], access: 'read' }); while (eatP(',')); expectP(')') }
      }
    } while (eatP(','))
  }

  /** Resolves a statement's references against its scope and returns the ones that name an outer scope (a correlated subquery). */
  function resolve(refs: Ref[], scope: Scope, aliases: Set<string>, outer: boolean): Ref[] {
    const left: Ref[] = []
    const only = scope.real.length === 1 && [...scope.aliases.values()].every((v) => v === scope.real[0]) ? scope.real[0]! : null
    for (const r of refs) {
      const column = r.parts[r.parts.length - 1]!
      if (r.table) { add(r.table, column, r.access); continue }
      if (r.parts.length === 1) {
        if (aliases.has(column)) continue
        if (column === '*') { for (const t of scope.real.length ? scope.real : [null]) add(scope.real.length === 1 ? scope.real[0]! : t, '*', r.access); continue }
        if (scope.real.length === 0 && scope.aliases.size) continue // a column of a derived table
        add(only, column, r.access)
        continue
      }
      const q = r.parts[r.parts.length - 2]!
      if (scope.aliases.has(q)) { const t = scope.aliases.get(q)!; if (t) add(t, column, r.access); continue }
      if (q === 'excluded') continue // the row an on conflict clause proposes
      if (r.parts.length >= 3) add(r.parts.slice(0, -1).join('.'), column, r.access)
      else if (outer) left.push(r)
      else add(q, column, r.access)
    }
    return left
  }

  function select(): Ref[] {
    const scope: Scope = { aliases: new Map(), real: [] }, aliases = new Set<string>(), refs: Ref[] = []
    if (eatW('distinct') && eatW('on')) { expectP('('); refs.push(...expr(new Set())); expectP(')') }
    refs.push(...expr(new Set(['from', ...SETOPS]), false, aliases))
    if (eatW('from')) from(scope, refs)
    refs.push(...expr(SETOPS))
    const left = resolve(refs, scope, aliases, true)
    if (isW(peek(), ...SETOPS)) { i++; if (!eatW('all')) eatW('distinct'); expectW('select'); left.push(...select()) }
    return left
  }
  function setList(table: string, refs: Ref[]): void {
    do { const t = chain(); add(table, t[t.length - 1]!, 'write'); expectP('='); refs.push(...expr(CLAUSES, true)) } while (eatP(','))
  }
  function body(): Ref[] {
    const left: Ref[] = []
    if (eatW('with')) {
      eatW('recursive')
      do {
        const n = name(); ctes.add(n)
        if (isP(peek(), '(')) skipParens()
        expectW('as'); eatW('not'); eatW('materialized'); expectP('(')
        left.push(...body()); expectP(')')
      } while (eatP(','))
    }
    const t = peek()
    if (!t || t.k !== 'word') return fail('a statement')
    i++
    op ||= t.v
    const refs: Ref[] = []
    if (t.v === 'select') { left.push(...select()); return left }
    if (t.v === 'insert') {
      expectW('into')
      const table = chain().join('.'), scope: Scope = { aliases: new Map([[table, table]]), real: [table] }
      tables.add(table)
      if (eatW('as')) name()
      if (isP(peek(), '(') && !isW(peek(1), 'select')) { i++; do { const c = chain(); add(table, c[c.length - 1]!, 'write') } while (eatP(',')); expectP(')') }
      if (eatW('select')) refs.push(...select())
      else refs.push(...expr(new Set(['on', 'returning'])))
      if (eatW('on')) {
        expectW('conflict')
        if (isP(peek(), '(')) { i++; refs.push(...expr(new Set())); expectP(')') }
        if (eatW('where')) refs.push(...expr(new Set(['do'])))
        expectW('do')
        if (!eatW('nothing')) { expectW('update'); expectW('set'); setList(table, refs); if (eatW('where')) refs.push(...expr(new Set(['returning']))) }
      }
      if (eatW('returning')) refs.push(...expr(new Set()))
      left.push(...resolve(refs, scope, new Set(), true))
      return left
    }
    if (t.v === 'update' || t.v === 'delete') {
      if (t.v === 'delete') expectW('from')
      eatW('only')
      const scope: Scope = { aliases: new Map(), real: [] }
      tableRef(scope, refs)
      const table = scope.real[0] ?? fail('a table')
      if (t.v === 'update') { expectW('set'); setList(table, refs) }
      if (eatW('from') || eatW('using')) from(scope, refs)
      refs.push(...expr(new Set()))
      left.push(...resolve(refs, scope, new Set(), true))
      return left
    }
    return fail(`unsupported ${t.v}`)
  }

  while (i < toks.length) {
    const rest = body()
    resolve(rest, { aliases: new Map(), real: [] }, new Set(), false)
    if (i < toks.length && !eatP(';')) fail('unexpected token')
  }
  if (!op) fail('empty statement')
  return { op, tables: [...tables].sort(), columns: [...columns.values()].sort((a, b) => `${a.table}.${a.column}.${a.access}`.localeCompare(`${b.table}.${b.column}.${b.access}`)) }
}
