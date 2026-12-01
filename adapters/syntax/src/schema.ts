// Schema facts (#609): the tables, columns, indexes, foreign keys and triggers a migration or DDL file declares, and the ordered changes it makes
// to them. SQL (plain DDL, Flyway V__ and R__, golang-migrate, Prisma migration.sql) is read here by a statement scanner, not by the Tree-sitter
// grammar, which does not parse ALTER TABLE; Alembic reads its `op` calls with the Python grammar and EF Core migrations are read by the C# adapter,
// both into the `Op` shape below. Nothing is run, and a statement this reader does not know is skipped, never guessed.
import path from 'node:path'
import type { Range } from './common.js'
import { byteOffsets } from './offsets.js'

/** One change a migration makes, or one declaration a DDL file makes: `at` is the character range the fact cites. */
export type Op = {
  op: 'create_table' | 'drop_table' | 'rename_table' | 'create_view' | 'drop_view' | 'add_column' | 'drop_column' | 'rename_column' | 'alter_column'
    | 'create_index' | 'drop_index' | 'add_foreign_key' | 'add_primary_key' | 'drop_constraint' | 'create_trigger' | 'drop_trigger'
    | 'backfill' | 'create_type' | 'drop_type' | 'create_sequence' | 'drop_sequence'
  /** The table of a change; empty for a type or a sequence, which belong to a schema and not to one table (#659). */
  table: string
  at: [number, number]
  column?: string; to?: string; type?: string; nullable?: boolean; primary_key?: boolean
  name?: string; columns?: string[]; ref_table?: string; ref_columns?: string[]; unique?: boolean; timing?: string
  /** A column with a default (or generated value), so adding it NOT NULL fills the rows that exist (#611). */
  default?: boolean
  /** CREATE INDEX CONCURRENTLY, which takes no write lock (#611). */
  concurrent?: boolean
  /** What a `create_type` makes: `enum`, `composite`, `domain` or `range`; its enum values are `columns`, a sequence's `OWNED BY table.column` is `ref_table` and `columns` (#659). */
  kind?: string
  /** `update`, `delete` or `insert` for a `backfill`: a statement that rewrites the rows of a table (#611). */
  statement?: string
}

type Tok = { k: 'word' | 'ident' | 'str' | 'num' | 'p'; t: string; s: number; e: number }
const stripQuotes = (s: string) => s.replace(/^["`[](.*)["`\]]$/s, '$1')

/** Words, quoted identifiers, strings and punctuation of a SQL text, with comments dropped and a `$$ ... $$` body one string. */
function tokens(text: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  while (i < text.length) {
    const c = text[i]!, s = i
    if (/\s/.test(c)) { i++; continue }
    if (text.startsWith('--', i)) { while (i < text.length && text[i] !== '\n') i++; continue }
    if (text.startsWith('/*', i)) { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 2; continue }
    if (c === "'") { i++; while (i < text.length && !(text[i] === "'" && text[i + 1] !== "'")) i += text[i] === "'" ? 2 : text[i] === '\\' ? 2 : 1; i++; out.push({ k: 'str', t: text.slice(s, i), s, e: i }); continue }
    if (c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c
      i++; while (i < text.length && text[i] !== close && text[i] !== '\n') i++
      i++
      out.push({ k: 'ident', t: text.slice(s, i), s, e: i }); continue
    }
    const dollar = /^\$[A-Za-z_]*\$/.exec(text.slice(i, i + 40))
    if (dollar) { const e = text.indexOf(dollar[0], i + dollar[0].length); i = e < 0 ? text.length : e + dollar[0].length; out.push({ k: 'str', t: text.slice(s, i), s, e: i }); continue }
    const word = /^[A-Za-z_\u0080-￿][\w$\u0080-￿]*/.exec(text.slice(i, i + 200))
    if (word) {
      i += word[0].length
      // T-SQL's GO, alone on its line, ends a batch as a semicolon does.
      if (/^go$/i.test(word[0]) && /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', s - 1) + 1, s)) && /^[ \t]*(\r?\n|$)/.test(text.slice(i))) out.push({ k: 'p', t: ';', s, e: i })
      else out.push({ k: 'word', t: word[0], s, e: i })
      continue
    }
    const num = /^\d+(\.\d+)?/.exec(text.slice(i, i + 40))
    if (num) { i += num[0].length; out.push({ k: 'num', t: num[0], s, e: i }); continue }
    i++; out.push({ k: 'p', t: c, s, e: i })
  }
  return out
}

const up = (t: Tok | undefined) => (t?.k === 'word' ? t.t.toUpperCase() : '')
/** Statements: split at `;` outside parentheses, and for CREATE statements outside BEGIN ... END (and CASE ... END) bodies. */
function statements(all: Tok[]): Tok[][] {
  const out: Tok[][] = []
  let cur: Tok[] = [], depth = 0, block = 0
  for (let i = 0; i < all.length; i++) {
    const t = all[i]!
    if (t.k === 'p' && t.t === '(') depth++
    else if (t.k === 'p' && t.t === ')') depth = Math.max(0, depth - 1)
    else if (up(cur[0]) === 'CREATE') {
      const w = up(t)
      if (w === 'BEGIN' || w === 'CASE') block++
      else if (w === 'END' && !['IF', 'LOOP', 'WHILE', 'REPEAT'].includes(up(all[i + 1]))) block = Math.max(0, block - 1)
    }
    if (t.k === 'p' && t.t === ';' && depth === 0 && block === 0) { if (cur.length) out.push(cur); cur = []; continue }
    cur.push(t)
  }
  if (cur.length) out.push(cur)
  return out
}

/** The tokens of each top-level comma-separated part of `toks`. */
function split(toks: Tok[]): Tok[][] {
  const parts: Tok[][] = [[]]
  let depth = 0
  for (const t of toks) {
    if (t.k === 'p' && t.t === '(') depth++
    else if (t.k === 'p' && t.t === ')') depth--
    if (t.k === 'p' && t.t === ',' && depth === 0) parts.push([])
    else parts[parts.length - 1]!.push(t)
  }
  return parts.filter((p) => p.length)
}

/** A possibly schema-qualified name starting at `at`: its dotted text and the index after it. */
function qname(toks: Tok[], at: number): { name: string; next: number } | undefined {
  const parts: string[] = []
  let i = at
  while (toks[i] && (toks[i]!.k === 'ident' || toks[i]!.k === 'word')) {
    parts.push(stripQuotes(toks[i]!.t))
    if (toks[i + 1]?.k === 'p' && toks[i + 1]!.t === '.') i += 2
    else { i++; break }
  }
  return parts.length ? { name: parts.join('.'), next: i } : undefined
}

/** The index of the `)` that closes the `(` at `open`. */
function close(toks: Tok[], open: number): number {
  let depth = 0
  for (let i = open; i < toks.length; i++) {
    if (toks[i]!.k === 'p' && toks[i]!.t === '(') depth++
    else if (toks[i]!.k === 'p' && toks[i]!.t === ')' && --depth === 0) return i
  }
  return toks.length
}

/** The column names of a parenthesised list at `open`, each the first name of its part (a key part's order or expression is dropped). */
function columnList(text: string, toks: Tok[], open: number): { columns: string[]; next: number } | undefined {
  if (toks[open]?.t !== '(') return undefined
  const end = close(toks, open)
  return { columns: split(toks.slice(open + 1, end)).map((p) => (p.length === 1 || p[1]?.k === 'word' || (p[1]?.t === '(' && p[2]?.k === 'num') ? stripQuotes(p[0]!.t) : text.slice(p[0]!.s, p.at(-1)!.e))), next: end + 1 }
}

const COLUMN_STOP = new Set(['NOT', 'NULL', 'DEFAULT', 'PRIMARY', 'UNIQUE', 'REFERENCES', 'CHECK', 'CONSTRAINT', 'GENERATED', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'COLLATE', 'COMMENT', 'IDENTITY', 'ON', 'AS'])
const CONSTRAINT_START = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'INDEX', 'KEY', 'FULLTEXT', 'SPATIAL', 'EXCLUDE', 'LIKE', 'PERIOD'])

/** A column definition (`name type [constraints]`) from `toks`, with the key and reference an inline constraint makes. */
function column(text: string, toks: Tok[], table: string, extra: Op[]): Op | undefined {
  const name = toks[0]
  if (!name || (name.k !== 'word' && name.k !== 'ident')) return undefined
  let i = 1, depth = 0
  for (; toks[i]; i++) {
    if (toks[i]!.k === 'p') depth += toks[i]!.t === '(' ? 1 : toks[i]!.t === ')' ? -1 : 0
    else if (depth === 0 && toks[i]!.k === 'word' && COLUMN_STOP.has(up(toks[i]))) break
  }
  const type = text.slice(toks[1]?.s ?? name.e, toks[i - 1]?.e ?? name.e).replace(/\s+/g, ' ').trim()
  const words = toks.slice(i).map(up)
  const has = (...w: string[]) => words.some((_, j) => w.every((x, k) => words[j + k] === x))
  const primary = has('PRIMARY', 'KEY')
  const filled = has('DEFAULT') || has('GENERATED') || has('IDENTITY') || has('AUTO_INCREMENT') || has('AUTOINCREMENT') || /^(big|small)?serial/i.test(type)
  const col: Op = { op: 'add_column', table, column: stripQuotes(name.t), type, nullable: !(has('NOT', 'NULL') || primary), ...(filled ? { default: true } : {}), ...(primary ? { primary_key: true } : {}), at: [name.s, toks.at(-1)!.e] }
  const ref = toks.findIndex((t) => up(t) === 'REFERENCES')
  if (ref >= 0) {
    const target = qname(toks, ref + 1)
    if (target) extra.push({ op: 'add_foreign_key', table, columns: [col.column!], ref_table: target.name, ref_columns: columnList(text, toks, target.next)?.columns ?? [], at: [toks[ref]!.s, toks.at(-1)!.e] })
  }
  const unique = toks.find((t) => up(t) === 'UNIQUE')
  if (unique && !primary) extra.push({ op: 'create_index', table, name: `${table.split('.').at(-1)}_${col.column}_key`, columns: [col.column!], unique: true, at: [unique.s, unique.e] })
  return col
}

/** A table constraint or key (`PRIMARY KEY (a)`, `CONSTRAINT n FOREIGN KEY (a) REFERENCES t (b)`, MySQL `KEY n (a)`), as an op. */
function constraint(text: string, toks: Tok[], table: string): Op | undefined {
  let i = 0, name: string | undefined
  if (up(toks[0]) === 'CONSTRAINT') { name = stripQuotes(toks[1]?.t ?? ''); i = 2 }
  const at: [number, number] = [toks[0]!.s, toks.at(-1)!.e]
  const first = up(toks[i]), second = up(toks[i + 1])
  if (first === 'PRIMARY') { const l = columnList(text, toks, i + 2); return l && { op: 'add_primary_key', table, ...(name ? { name } : {}), columns: l.columns, at } }
  if (first === 'FOREIGN') {
    const l = columnList(text, toks, i + 2)
    const r = toks.findIndex((t, j) => j > i && up(t) === 'REFERENCES'), target = r >= 0 ? qname(toks, r + 1) : undefined
    return l && target && { op: 'add_foreign_key', table, ...(name ? { name } : {}), columns: l.columns, ref_table: target.name, ref_columns: columnList(text, toks, target.next)?.columns ?? [], at }
  }
  if (first === 'UNIQUE' || first === 'INDEX' || first === 'KEY' || first === 'FULLTEXT' || first === 'SPATIAL') {
    let j = i + 1
    if (first === 'UNIQUE' && (second === 'KEY' || second === 'INDEX')) j++
    const label = toks[j] && toks[j]!.t !== '(' ? stripQuotes(toks[j]!.t) : undefined
    const l = columnList(text, toks, label ? j + 1 : j)
    return l && { op: 'create_index', table, name: name ?? label ?? `${table.split('.').at(-1)}_${l.columns.join('_')}_${first === 'UNIQUE' ? 'key' : 'idx'}`, columns: l.columns, ...(first === 'UNIQUE' ? { unique: true } : {}), at }
  }
  return undefined
}

function createTable(text: string, toks: Tok[], at: number): Op[] {
  let i = at
  if (up(toks[i]) === 'IF' && up(toks[i + 1]) === 'NOT') i += 3
  const name = qname(toks, i)
  if (!name || toks[name.next]?.t !== '(') return []
  const ops: Op[] = [{ op: 'create_table', table: name.name, at: [toks[0]!.s, toks.at(-1)!.e] }]
  const end = close(toks, name.next)
  for (const part of split(toks.slice(name.next + 1, end))) {
    const extra: Op[] = []
    const op = CONSTRAINT_START.has(up(part[0])) ? constraint(text, part, name.name) : column(text, part, name.name, extra)
    if (op) ops.push(op, ...extra)
  }
  return ops
}

function alterTable(text: string, toks: Tok[], at: number): Op[] {
  let i = at
  if (up(toks[i]) === 'IF' && up(toks[i + 1]) === 'EXISTS') i += 2
  if (up(toks[i]) === 'ONLY') i++
  const table = qname(toks, i)
  if (!table) return []
  const ops: Op[] = []
  for (const part of split(toks.slice(table.next))) {
    const w = up(part[0]), range: [number, number] = [part[0]!.s, part.at(-1)!.e]
    let j = 1
    if (w === 'ADD') {
      if (up(part[j]) === 'COLUMN') j++
      if (up(part[j]) === 'IF' && up(part[j + 1]) === 'NOT') j += 3
      const rest = part.slice(j), extra: Op[] = []
      const op = CONSTRAINT_START.has(up(rest[0])) ? constraint(text, rest, table.name) : column(text, rest, table.name, extra)
      if (op) ops.push({ ...op, at: range }, ...extra)
    } else if (w === 'DROP') {
      if (up(part[j]) === 'COLUMN') j++
      if (up(part[j]) === 'IF' && up(part[j + 1]) === 'EXISTS') j += 2
      const kind = up(part[1])
      if (kind === 'CONSTRAINT' || kind === 'FOREIGN' || kind === 'INDEX' || kind === 'KEY' || kind === 'PRIMARY') {
        const named = kind === 'CONSTRAINT' || kind === 'INDEX' || kind === 'KEY' ? part.slice(j).find((t) => t.k !== 'p') : undefined
        if (kind === 'FOREIGN' || kind === 'PRIMARY') ops.push({ op: 'drop_constraint', table: table.name, name: kind === 'PRIMARY' ? 'primary_key' : stripQuotes(part[3]?.t ?? ''), at: range })
        else if (named) ops.push({ op: 'drop_constraint', table: table.name, name: stripQuotes(named.t), at: range })
      } else if (part[j]) ops.push({ op: 'drop_column', table: table.name, column: stripQuotes(part[j]!.t), at: range })
    } else if (w === 'RENAME') {
      if (up(part[1]) === 'COLUMN' || (up(part[2]) === 'TO' && part[1])) {
        const from = up(part[1]) === 'COLUMN' ? part[2] : part[1], to = part.find((t, k) => k > 1 && up(part[k - 1]) === 'TO')
        if (from && to) ops.push({ op: 'rename_column', table: table.name, column: stripQuotes(from.t), to: stripQuotes(to.t), at: range })
      } else if (up(part[1]) === 'TO' || up(part[1]) === 'AS') { if (part[2]) ops.push({ op: 'rename_table', table: table.name, to: stripQuotes(part[2].t), at: range }) }
    } else if (w === 'ALTER' || w === 'MODIFY') {
      if (up(part[j]) === 'COLUMN') j++
      const col = part[j]
      if (!col) continue
      const rest = part.slice(j + 1), words = rest.map(up)
      const typeAt = w === 'MODIFY' ? 0 : words.indexOf('TYPE') >= 0 ? words.indexOf('TYPE') + 1 : -1
      const type = typeAt >= 0 && rest[typeAt] ? text.slice(rest[typeAt]!.s, rest.at(-1)!.e).replace(/\s+/g, ' ').trim().replace(/\s+(USING|COLLATE|NOT|NULL|DEFAULT)\b.*$/i, '') : undefined
      const nullable = words.join(' ').includes('SET NOT NULL') || (w === 'MODIFY' && words.join(' ').includes('NOT NULL')) ? false : words.join(' ').includes('DROP NOT NULL') || (w === 'MODIFY' && !words.includes('NOT')) ? true : undefined
      if (type !== undefined || nullable !== undefined) ops.push({ op: 'alter_column', table: table.name, column: stripQuotes(col.t), ...(type ? { type } : {}), ...(nullable !== undefined ? { nullable } : {}), at: range })
    } else if (w === 'CHANGE') {
      if (up(part[j]) === 'COLUMN') j++
      const from = part[j], to = part[j + 1]
      if (from && to) {
        const extra: Op[] = [], c = column(text, part.slice(j + 1), table.name, extra)
        if (c) ops.push({ op: 'alter_column', table: table.name, column: stripQuotes(from.t), to: stripQuotes(to.t), type: c.type!, nullable: c.nullable!, at: range })
        else ops.push({ op: 'rename_column', table: table.name, column: stripQuotes(from.t), to: stripQuotes(to.t), at: range })
      }
    }
  }
  return ops
}

/** Every schema fact of a SQL text, in source order. */
export function sqlOps(text: string): Op[] {
  const ops: Op[] = []
  for (const s of statements(tokens(text))) {
    const w = s.map(up)
    let i = 1
    if (w[0] === 'ALTER' && w[1] === 'TABLE') { ops.push(...alterTable(text, s, 2)); continue }
    if (w[0] === 'DROP') {
      let j = 1
      while (['TEMPORARY', 'TEMP', 'MATERIALIZED', 'CONCURRENTLY'].includes(w[j]!)) j++
      const kind = w[j]
      j++
      if (w[j] === 'IF' && w[j + 1] === 'EXISTS') j += 2
      const at: [number, number] = [s[0]!.s, s.at(-1)!.e]
      if (kind === 'TABLE' || kind === 'VIEW') for (const part of split(s.slice(j))) { const n = qname(part, 0); if (n) ops.push({ op: kind === 'TABLE' ? 'drop_table' : 'drop_view', table: n.name, at: [part[0]!.s, part.at(-1)!.e] }) }
      else if (kind === 'INDEX') { const n = qname(s, j), on = s.findIndex((t) => up(t) === 'ON'), t = on >= 0 ? qname(s, on + 1) : undefined; if (n) ops.push({ op: 'drop_index', table: t?.name ?? '', name: n.name.split('.').at(-1)!, at }) }
      else if (kind === 'TYPE' || kind === 'DOMAIN' || kind === 'SEQUENCE') for (const part of split(s.slice(j))) { const n = qname(part, 0); if (n) ops.push({ op: kind === 'SEQUENCE' ? 'drop_sequence' : 'drop_type', table: '', name: n.name, at: [part[0]!.s, part.at(-1)!.e] }) }
      else if (kind === 'TRIGGER') { const n = qname(s, j), on = s.findIndex((t) => up(t) === 'ON'), t = on >= 0 ? qname(s, on + 1) : undefined; if (n) ops.push({ op: 'drop_trigger', table: t?.name ?? '', name: n.name.split('.').at(-1)!, at }) }
      continue
    }
    // A statement that rewrites rows (#611): the migration's backfill, which a later rule weighs against the DDL beside it.
    const verb = w[0] === 'UPDATE' ? 'update' : w[0] === 'DELETE' && w[1] === 'FROM' ? 'delete' : w[0] === 'INSERT' && w.includes('SELECT') ? 'insert' : undefined
    if (verb) {
      let j = verb === 'update' ? 1 : verb === 'delete' ? 2 : w.indexOf('INTO') + 1
      if (w[j] === 'ONLY') j++
      const target = j > 0 ? qname(s, j) : undefined
      if (target) ops.push({ op: 'backfill', table: target.name, statement: verb, at: [s[0]!.s, s.at(-1)!.e] })
      continue
    }
    if (w[0] !== 'CREATE') continue
    if (w[i] === 'OR' && w[i + 1] === 'REPLACE') i += 2
    while (['TEMPORARY', 'TEMP', 'UNLOGGED', 'GLOBAL', 'LOCAL', 'VOLATILE', 'EXTERNAL', 'VIRTUAL', 'CONSTRAINT'].includes(w[i]!)) i++
    const unique = w[i] === 'UNIQUE'
    if (unique) i++
    while (['CLUSTERED', 'NONCLUSTERED', 'FULLTEXT', 'SPATIAL', 'BITMAP'].includes(w[i]!)) i++
    const at: [number, number] = [s[0]!.s, s.at(-1)!.e]
    if (w[i] === 'TABLE') ops.push(...createTable(text, s, i + 1))
    else if (w[i] === 'INDEX') {
      let j = i + 1
      const concurrent = w[j] === 'CONCURRENTLY'
      if (concurrent) j++
      if (w[j] === 'IF' && w[j + 1] === 'NOT') j += 3
      const named = w[j] !== 'ON' ? qname(s, j) : undefined
      const on = s.findIndex((t, k) => k >= j && up(t) === 'ON'), table = on >= 0 ? (up(s[on + 1]) === 'ONLY' ? qname(s, on + 2) : qname(s, on + 1)) : undefined
      const open = table ? s.findIndex((t, k) => k >= table.next && t.t === '(') : -1
      const l = open >= 0 ? columnList(text, s, open) : undefined
      if (table && l) ops.push({ op: 'create_index', table: table.name, name: named?.name.split('.').at(-1) ?? `${table.name.split('.').at(-1)}_${l.columns.join('_')}_idx`, columns: l.columns, ...(unique ? { unique: true } : {}), ...(concurrent ? { concurrent: true } : {}), at })
    } else if (w[i] === 'TRIGGER') {
      let j = i + 1
      if (w[j] === 'IF' && w[j + 1] === 'NOT') j += 3
      const named = qname(s, j), on = s.findIndex((t, k) => k > j && up(t) === 'ON'), table = on >= 0 ? qname(s, on + 1) : undefined
      const timing = named ? w.slice(named.next).slice(0, on - named.next).join(' ').toLowerCase() : ''
      if (named && table) ops.push({ op: 'create_trigger', table: table.name, name: named.name.split('.').at(-1)!, timing, at })
    } else if (w[i] === 'TYPE' || w[i] === 'DOMAIN' || w[i] === 'SEQUENCE') {
      let j = i + 1
      if (w[j] === 'IF' && w[j + 1] === 'NOT') j += 3
      const n = qname(s, j)
      if (!n) continue
      if (w[i] === 'SEQUENCE') {
        const owned = w.indexOf('OWNED'), by = owned >= 0 && w[owned + 1] === 'BY' ? qname(s, owned + 2) : undefined, parts = by?.name.split('.')
        ops.push({ op: 'create_sequence', table: '', name: n.name, at, ...(parts && parts.length > 1 ? { ref_table: parts.slice(0, -1).join('.'), columns: [parts.at(-1)!] } : {}) })
      } else {
        const as = w[n.next] === 'AS' ? n.next + 1 : -1, open = s.findIndex((t, k) => k > n.next && t.t === '(')
        const kind = w[i] === 'DOMAIN' ? 'domain' : w[as] === 'ENUM' ? 'enum' : w[as] === 'RANGE' ? 'range' : 'composite'
        const values = kind === 'enum' && open >= 0 ? split(s.slice(open + 1, close(s, open))).map((p) => p[0]!.t.replace(/^'(.*)'$/s, '$1').replace(/''/g, "'")) : undefined
        ops.push({ op: 'create_type', table: '', name: n.name, kind, at, ...(values ? { columns: values } : {}) })
      }
    } else if (w[i] === 'VIEW' || (w[i] === 'MATERIALIZED' && w[i + 1] === 'VIEW')) {
      let j = i + (w[i] === 'VIEW' ? 1 : 2)
      if (w[j] === 'IF' && w[j + 1] === 'NOT') j += 3
      const n = qname(s, j)
      if (n) ops.push({ op: 'create_view', table: n.name, at })
    }
  }
  return ops
}

/** What a migration file's name says about its place in the order: Flyway `V1_2__x.sql` (or `R__`), golang-migrate `0003_x.up.sql`, Prisma `<timestamp>_x/migration.sql`. */
export function migrationOf(file: string): { version?: string; skip?: boolean } {
  const base = path.posix.basename(file)
  if (/^U\d/i.test(base) || /\.down\.sql$/i.test(base)) return { skip: true }
  const flyway = /^V(\d+(?:[._]\d+)*)__/i.exec(base)
  if (flyway) return { version: flyway[1]!.replace(/_/g, '.') }
  if (/^R__/i.test(base)) return { version: 'R' }
  const numbered = /^(\d+)_.*\.(up\.)?sql$/i.exec(base)
  if (numbered) return { version: numbered[1]! }
  const folder = base === 'migration.sql' ? /^(\d{8,})_/.exec(path.posix.basename(path.posix.dirname(file))) : null
  return folder ? { version: folder[1]! } : {}
}

type Fact = Record<string, unknown>
export type Emit = { file: string; source: string; range: (at: [number, number]) => Range; version?: string; down?: string; revision?: string; origin?: 'syntax' | 'framework_adapter'; /** The local id of the table symbol a change's table names, when the run declares one: the change is then a resolved edge to it (#659). */ tableOf?: (table: string) => string | undefined; localId: (kind: string, name: string) => string }

/**
 * The symbols and relationships of a file's ops. A column, index, foreign key or trigger is a symbol (kind field, property, property, function, with
 * the signature saying which) named `table.member`; each op is also a `references` relationship from the file to the table, rule `migration`, whose
 * detail is the change, so the order of changes per table is a query over relationships and not a second store.
 */
export function schemaFacts(ops: Op[], e: Emit): { symbols: Fact[]; relationships: Fact[] } {
  const symbols: Fact[] = [], relationships: Fact[] = [], seen = new Set<string>()
  const symbol = (kind: string, table: string, name: string, signature: string, at: [number, number]) => {
    const qn = table ? `${table}.${name}` : name, key = `${kind}\u0000${qn}`
    if (seen.has(key)) return
    seen.add(key)
    symbols.push({ local_id: e.localId(kind, `${qn}#${at[0]}`), path: e.file, kind, name, qualified_name: qn, range: e.range(at), signature })
  }
  for (const [n, op] of ops.entries()) {
    const list = (c?: string[]) => (c ?? []).join(', ')
    if (op.op === 'add_column') symbol('field', op.table, op.column!, `column ${op.type || 'unknown'}${op.nullable === false ? ' not null' : ''}${op.primary_key ? ' primary key' : ''}`, op.at)
    else if (op.op === 'create_index') symbol('property', op.table, op.name!, `${op.unique ? 'unique ' : ''}index (${list(op.columns)})`, op.at)
    else if (op.op === 'add_primary_key') symbol('property', op.table, op.name ?? 'primary_key', `primary key (${list(op.columns)})`, op.at)
    else if (op.op === 'add_foreign_key') symbol('property', op.table, op.name ?? `fk_${op.table.split('.').at(-1)}_${(op.columns ?? []).join('_')}`, `foreign key (${list(op.columns)}) references ${op.ref_table}${op.ref_columns?.length ? ` (${list(op.ref_columns)})` : ''}`, op.at)
    else if (op.op === 'create_trigger') symbol('function', op.table, op.name!, `trigger ${op.timing || ''} on ${op.table}`.replace(/\s+/g, ' '), op.at)
    // A type or a sequence belongs to a schema, not a table (#659): a symbol (an enum, a type alias or a variable), and a change that no table's timeline folds.
    else if (op.op === 'create_type') symbol(op.kind === 'enum' ? 'enum' : 'type_alias', '', op.name!, `${op.kind} type${op.columns ? ` (${list(op.columns)})` : ''}`, op.at)
    else if (op.op === 'create_sequence') symbol('variable', '', op.name!, `sequence${op.ref_table ? ` owned by ${op.ref_table}.${list(op.columns)}` : ''}`, op.at)
    const detail: Record<string, string> = {
      rule: /_(type|sequence)$/.test(op.op) ? 'migration_object' : 'migration', source: e.source, op: op.op, table: op.table, seq: String(n),
      ...(op.column ? { column: op.column } : {}), ...(op.to ? { to: op.to } : {}), ...(op.type ? { type: op.type } : {}),
      ...(op.nullable !== undefined ? { nullable: String(op.nullable) } : {}), ...(op.primary_key ? { primary_key: 'true' } : {}), ...(op.name ? { constraint: op.name } : {}),
      ...(op.columns ? { columns: list(op.columns) } : {}), ...(op.ref_table ? { ref_table: op.ref_table } : {}), ...(op.ref_columns ? { ref_columns: list(op.ref_columns) } : {}),
      ...(op.unique ? { unique: 'true' } : {}), ...(op.timing ? { timing: op.timing } : {}),
      ...(op.kind ? { kind: op.kind } : {}),
      ...(op.default ? { default: 'true' } : {}), ...(op.concurrent ? { concurrent: 'true' } : {}), ...(op.statement ? { statement: op.statement } : {}),
      ...(e.version ? { version: e.version } : {}), ...(e.down !== undefined ? { down: e.down } : {}), ...(e.revision ? { revision: e.revision } : {}),
    }
    const declared = op.table ? e.tableOf?.(op.table) : undefined
    relationships.push({
      type: 'references', origin: e.origin ?? 'framework_adapter', source: { file: e.file }, site: { path: e.file, range: e.range(op.at) },
      ...(declared ? { resolution: 'resolved', target: { symbol: declared } } : { resolution: 'unresolved', reason: 'outside_capability' }),
      detail: { ...detail, name: op.table },
    })
  }
  return { symbols, relationships }
}

/** A function from a character range of `text` to the protocol's range. */
export function ranger(text: string): (at: [number, number]) => Range {
  const bytes = byteOffsets(text), breaks: number[] = []
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) breaks.push(i)
  const line = (i: number) => { let lo = 0, hi = breaks.length; while (lo < hi) { const m = (lo + hi) >> 1; if (breaks[m]! < i) lo = m + 1; else hi = m } return lo + 1 }
  return ([a, b]) => ({ start_byte: bytes[a]!, end_byte: Math.max(bytes[b]!, bytes[a]! + 1), start_line: line(a), end_line: line(Math.max(a, b - 1)) })
}
