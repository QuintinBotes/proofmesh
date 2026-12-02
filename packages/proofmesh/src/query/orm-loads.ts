// ORM load versus read (#98, FR2170 to FR2174): for each TypeORM query call in a function, the entity columns it loads, set against the
// entity properties that same function then reads. The load side is read from the captured source by pattern; the read side is the
// resolved `references` the adapter recorded. A wide entity loaded whole and barely read is over-fetching.
// Column sites beyond that (#612, FR4000 to FR4009): the same loads for Prisma Client and SQLAlchemy (their reads are not tracked), the
// writes of all three, and the columns of raw SQL, which `sql-parse.ts` parses.
// Entity Framework (#612, #668): the C# adapter reads the sites with Roslyn and hands them over as `references` of rule `efcore_site`; the columns of an entity are in the
// `maps_to` detail. Those are read here, not matched from source.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'
import { balanced, prismaFound, pyRawFound, sqlalchemyFound, tsRawFound, typeormWriteFound, type Entity, type Found, type Orm, type RawSql, type WriteKind } from './column-sites.js'
import { membersUnder } from './members.js'
import type { SqlColumn } from './sql-parse.js'

export type OrmLoad = {
  symbol_id: string; qualified_name: string; path: string; line: number
  orm: Orm; table: string | null; entity: string; call: string; select: string[] | null
  loaded: string[]; read: string[]; used_in_query: string[]; unread: string[]; returned: boolean; over_fetch: boolean; reads_tracked: boolean
  /** The call sits inside a loop or an iteration callback of its function (#613; Prisma, SQLAlchemy and Entity Framework too, #668). */
  in_loop: boolean
  /** The call loads many rows (find, findBy, getMany, findMany, `.all()`) with no take or limit (#613, #668). */
  unbounded: boolean
  /** The load reads every column of the entity: no `select`, `load_only` or narrowing projection names a subset (#612). */
  all_columns: boolean
  /** Each column the query reads, by the name the database has: the columns it loads (a `select`, or all of them) and those only its where, order and filter clauses name, with the column symbol where DDL or a migration declares one (#658). */
  column_reads: ColumnRead[]
  /** The entity's table is inferred (an Entity Framework DbSet that did not bind, or an EF6 pluralized name), or the receiver is matched by name (a Prisma accessor or SQLAlchemy session in a file that does not import the ORM). Absent otherwise. */
  inferred?: boolean
}
export type ColumnRead = { column: string; via: Array<'select' | 'all_columns' | 'used_in_query'>; symbol_id?: string }
type Site = { symbol_id: string; qualified_name: string; path: string; line: number }
/** A written column the snapshot declares by DDL or a migration (#609): the column symbol. A column it does not declare is keyed by its table and name alone. */
export type ColumnSymbol = { column: string; symbol_id: string }
export type ColumnWrite = Site & { orm: Orm; table: string | null; entity: string; call: string; kind: WriteKind; columns: string[]; column_symbols: ColumnSymbol[]
  inferred?: boolean
  /** The write reaches the database from this function: false for an Entity Framework Add, Update or Remove in a function that never calls SaveChanges, whose caller saves it (#612). */
  saved: boolean }
export type RawQuery = Site & { api: string; op: string | null; tables: string[]; columns: Array<SqlColumn & { symbol_id?: string }>; resolved: boolean; reason: 'dynamic' | 'unparsed' | null }
type Fn = { id: string; qualified_name: string; path: string; file_id: string; hash: string | null; start_byte: number; end_byte: number; start_line: number }

const COLUMN = /@(?:Primary(?:Generated)?Column|Column|(?:Create|Update|Delete)DateColumn|VersionColumn)\b/
// A repository or manager find, or a query builder: `repo.find(`, `getRepository(E).find(`, `manager.find(E,` or `repo.createQueryBuilder(`.
const CALL = /(?:\b(\w+)|getRepository\(\s*(\w+)\s*\))\s*\.\s*(find\w*|createQueryBuilder)\s*\(/g
// A query builder only loads rows at one of these; `.select('p.id')` narrows it.
const TERMINAL = /\.(?:getMany|getOne|getManyAndCount|getOneOrFail)\s*\(/

/** The text from the `open` bracket at `at` to its match, or to the end when unbalanced. */
function block(text: string, at: number): string {
  const close = text[at] === '{' ? '}' : ')'
  let depth = 0
  for (let i = at; i < text.length; i++) {
    if (text[i] === text[at]) depth++
    else if (text[i] === close && --depth === 0) return text.slice(at, i + 1)
  }
  return text.slice(at)
}
const LOOP = /\b(?:for|while)\s*(?:await\s*)?\(|\bdo\s*\{|\.(?:forEach|map|flatMap|filter|reduce|some|every)\s*\(/g

/** Character ranges of a function body that run more than once: a loop's header and body, or the callback of an iteration method. Shortcut: a bracket inside a string can end a range early. */
function loopRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  for (const m of text.matchAll(LOOP)) {
    const open = m.index + m[0].length - 1
    let end = open + block(text, open).length
    if (!/^\.|^do/.test(m[0])) {
      // for (...) { body } or a single statement.
      const next = /\S/.exec(text.slice(end))
      if (next && text[end + next.index] === '{') end += next.index + block(text, end + next.index).length
      else if (next) end += Math.max(0, text.slice(end).search(/;|\n/)) + 1
    }
    ranges.push([m.index, end])
  }
  return ranges
}

/** Python ranges that run more than once (#668): the body of a `for` or `while` statement, and the element expression of a comprehension. Shortcut: a one-line `for x in y: call()` body and the iterable of a comprehension are not seen. */
function pyLoopRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  const lines = text.split('\n'), starts: number[] = []
  lines.reduce((n, l) => { starts.push(n); return n + l.length + 1 }, 0)
  for (const m of text.matchAll(/\b(?:for\s+[\w,\s()]+?\s+in\b|while\b)/g)) {
    const row = text.slice(0, m.index).split('\n').length - 1
    if (/^\s*(?:async\s+)?$/.test(text.slice(starts[row], m.index))) {
      const indent = /^\s*/.exec(lines[row]!)![0].length
      let last = row
      for (let i = row + 1; i < lines.length; i++) {
        if (lines[i]!.trim() && /^\s*/.exec(lines[i]!)![0].length <= indent) break
        last = i
      }
      if (last > row) ranges.push([starts[row]! + lines[row]!.length, starts[last]! + lines[last]!.length])
    } else if (m[0] !== 'while') {
      // A comprehension: the element expression before `for`, back to its opening bracket.
      let depth = 0, open = -1
      for (let i = m.index - 1; i >= 0 && open < 0; i--) { if (')]}'.includes(text[i]!)) depth++; else if ('([{'.includes(text[i]!) && depth-- === 0) open = i }
      if (open >= 0) ranges.push([open, m.index])
    }
  }
  return ranges
}

const names = (s: string, re: RegExp) => [...s.matchAll(re)].map((m) => m[1]!)

/** The columns a `find` options object or a query builder chain selects, or null when it loads the whole entity. */
function selected(call: string, args: string, chain: string): string[] | null {
  if (call === 'createQueryBuilder') {
    const parts = [...chain.matchAll(/\.(?:add)?[sS]elect\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")/g)].map((m) => m[1]!)
    const strings = parts.flatMap((p) => names(p, /['"]([^'"]+)['"]/g))
    // `select('p')` selects the alias, which is the whole entity.
    return strings.length && strings.every((s) => s.includes('.')) ? strings.map((s) => s.slice(s.indexOf('.') + 1)) : null
  }
  const object = /\bselect\s*:\s*\{([^}]*)\}/.exec(args), array = /\bselect\s*:\s*\[([^\]]*)\]/.exec(args)
  return object ? names(object[1]!, /(\w+)\s*:\s*true/g) : array ? names(array[1]!, /['"](\w+)['"]/g) : null
}

type Cls = { id: string; name: string; qualified_name: string; path: string; file_id: string; hash: string | null; start_byte: number; end_byte: number; table: string | null; maps: string | null }
const ormOf = (path: string, maps?: string | null): Orm => (path.endsWith('.prisma') ? 'prisma' : path.endsWith('.py') ? 'sqlalchemy' : path.endsWith('.cs') ? (maps && (JSON.parse(maps) as { rule?: string }).rule === 'linq2db_table' ? 'linq2db' : 'efcore') : 'typeorm')
const PRISMA_FIELD = /^\s*(\w+)\s+(\w+)(?:\?|\[\])?([^\n]*)/
const PY_COLUMN = /^[ \t]+(\w+)\s*(?::[^=\n]+)?=\s*(?:\w+\.)*(?:Column|mapped_column)\(([^\n]*)/gm
const escapeLike = (x: string) => x.replace(/[\\%_]/g, (c) => `\\${c}`)

export type OrmLoads = { loads: OrmLoad[]; writes: ColumnWrite[]; raw: RawQuery[]; entities: number; unresolved_sql: number; unmapped_sites: number
  /** The `deadline` passed (epoch ms) came first: the sites are those found before it (#730). */
  stopped?: true }
// The whole-snapshot answer is the same for every caller of one open snapshot, and several stages of one answer ask for it (#730). Never kept when a deadline cut it short.
const unfiltered = new WeakMap<Database.Database, OrmLoads>()
export function ormLoads(db: Database.Database, store: EvidenceStore, o: { entity?: string; pathPrefix?: string; deadline?: number }): OrmLoads {
  const everything = o.entity === undefined && o.pathPrefix === undefined
  const known = everything ? unfiltered.get(db) : undefined
  if (known) return known
  const r = ormLoadsOf(db, store, o)
  if (everything && !r.stopped) unfiltered.set(db, r)
  return r
}

function ormLoadsOf(db: Database.Database, store: EvidenceStore, o: { entity?: string; pathPrefix?: string; deadline?: number }): OrmLoads {
  const classes = db.prepare(`select s.id, s.name, s.qualified_name, f.path, s.file_id, f.content_hash as hash, s.start_byte, s.end_byte,
    (select t.qualified_name from edge e join symbol t on t.id = e.dst where e.src = s.id and e.type = 'maps_to' and e.resolution = 'resolved' limit 1) as "table",
    (select a.detail from edge e join assertion a on a.id = e.assertion_id where e.src = s.id and e.type = 'maps_to' and e.resolution = 'resolved' limit 1) as maps
    from symbol s join file f on f.id = s.file_id where s.id in (select src from edge where type = 'maps_to' and resolution = 'resolved')`).all() as Cls[]
  const subclasses = db.prepare("select e.src from edge e where e.dst = ? and e.type = 'inherits' and e.resolution = 'resolved'")
  const classById = db.prepare('select s.id, s.name, s.qualified_name, f.path, s.file_id, f.content_hash as hash, s.start_byte, s.end_byte from symbol s join file f on f.id = s.file_id where s.id = ?')
  // A SQLAlchemy subclass without a table of its own is mapped to the table of the class it extends.
  for (const c of classes.filter((x) => ormOf(x.path) === 'sqlalchemy')) {
    for (const todo = [c]; todo.length;) {
      const parent = todo.pop()!
      for (const { src } of subclasses.all(parent.id) as Array<{ src: string }>) {
        if (classes.some((x) => x.id === src)) continue
        const sub = { ...(classById.get(src) as Cls), table: parent.table }
        classes.push(sub)
        todo.push(sub)
      }
    }
  }
  // Each file is read once and sliced by bytes, so a member or a function costs its own size and not its file's (#730).
  const buffers = new Map<string, Buffer | undefined>(), strings = new Map<string, string>(), repoFields = new Map<string, Map<string, string>>()
  const bytes = (hash: string) => buffers.has(hash) ? buffers.get(hash) : (buffers.set(hash, store.read(hash)), buffers.get(hash))
  const hashes = new Map<string, string | null>()
  const hashOf = (fileId: string) => hashes.has(fileId) ? hashes.get(fileId)! : (hashes.set(fileId, (db.prepare('select content_hash from file where id = ?').get(fileId) as { content_hash: string | null }).content_hash), hashes.get(fileId)!)
  const textOf = (c: Cls) => (c.hash ? bytes(c.hash)?.subarray(c.start_byte, c.end_byte).toString('utf8') : undefined) ?? ''
  const supers = db.prepare("select dst from edge where src = ? and type = 'inherits' and resolution = 'resolved'")
  /** Column names of an entity and of the entity classes it extends, with the property ids that carry them. */
  const model = new Map<string, { columns: string[]; props: Set<string> }>()
  const owner = new Map<string, Entity>(), entities: Entity[] = []
  const prismaModels = new Set(classes.filter((c) => ormOf(c.path) === 'prisma').map((c) => c.name))
  for (const c of classes) {
    const orm = ormOf(c.path, c.maps), entity: Entity = { id: c.id, name: c.name, qualified_name: c.qualified_name, orm, table: c.table, columns: [] }
    entities.push(entity)
    if (orm === 'efcore' || orm === 'linq2db') {
      // The adapter lists each mapped property with its column name: { "Total": "total_amount" }.
      const listed = c.maps ? (JSON.parse(c.maps) as { columns?: string }).columns : undefined
      entity.inferred = c.maps !== null && 'inferred' in (JSON.parse(c.maps) as object)
      entity.columns = Object.entries(listed ? (JSON.parse(listed) as Record<string, string>) : {}).map(([field, column]) => ({ field, column }))
      continue
    }
    if (orm === 'prisma') {
      entity.relations = new Map()
      entity.columns = textOf(c).split('\n').slice(1).flatMap((line) => {
        const m = PRISMA_FIELD.exec(line.replace(/\/\/.*$/, ''))
        if (m && prismaModels.has(m[2]!)) entity.relations!.set(m[1]!, m[2]!)
        return !m || prismaModels.has(m[2]!) ? [] : [{ field: m[1]!, column: /@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(m[3]!)?.[1] ?? m[1]! }]
      })
      continue
    }
    if (orm === 'sqlalchemy') {
      for (const seen = new Set<string>(), todo = [c.id]; todo.length;) {
        const id = todo.pop()!
        if (seen.has(id)) continue
        seen.add(id)
        const declaring = id === c.id ? c : (classById.get(id) as Cls | undefined)
        if (declaring) for (const m of textOf(declaring).matchAll(PY_COLUMN)) if (!entity.columns.some((x) => x.field === m[1])) entity.columns.push({ field: m[1]!, column: /^\s*["'](\w+)["']/.exec(m[2]!)?.[1] ?? m[1]! })
        todo.push(...(supers.all(id) as Array<{ dst: string }>).map((r) => r.dst))
      }
      continue
    }
    const columns: string[] = [], props = new Set<string>(), seen = new Set<string>()
    for (let todo = [c.id]; todo.length;) {
      const id = todo.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      const qn = (db.prepare('select qualified_name from symbol where id = ?').get(id) as { qualified_name: string }).qualified_name
      for (const m of membersUnder(db, qn)) {
        if (m.name.includes('.')) continue
        props.add(m.id)
        if (id === c.id) owner.set(m.id, entity)
        const hash = hashOf(m.file_id)
        // The span of a property includes its decorators.
        if (hash && COLUMN.test(bytes(hash)?.subarray(m.start_byte, m.end_byte).toString('utf8') ?? '') && !columns.includes(m.name)) columns.push(m.name)
      }
      todo.push(...(supers.all(id) as Array<{ dst: string }>).map((r) => r.dst))
    }
    model.set(c.id, { columns, props })
    entity.columns = columns.map((x) => ({ field: x, column: x }))
  }
  const typeormByName = new Map(entities.filter((e) => e.orm === 'typeorm').map((e) => [e.name, e]))
  const prismaByAccessor = new Map(entities.filter((e) => e.orm === 'prisma').map((e) => [e.name[0]!.toLowerCase() + e.name.slice(1), e]))
  const pyByName = new Map(entities.filter((e) => e.orm === 'sqlalchemy').map((e) => [e.name, e]))
  const fns = (db.prepare(`select s.id, s.qualified_name, f.path, s.file_id, f.content_hash as hash, s.start_byte, s.end_byte, s.start_line from symbol s join file f on f.id = s.file_id
    where s.kind in ('function', 'method') and f.path like ? escape '\\' order by f.path, s.start_byte`).all(`${escapeLike(o.pathPrefix ?? '')}%`) as Fn[])
  const refs = db.prepare(`select p.id as property, p.name, a.detail from assertion a join symbol src on src.id = a.source_id join symbol p on p.id = a.target_id
    where a.type = 'references' and a.resolution = 'resolved' and p.kind in ('property', 'field') and src.file_id = ? and src.start_byte >= ? and src.end_byte <= ?`)
  type Ref = { property: string; name: string; detail: string | null }
  const loads: OrmLoad[] = [], writes: ColumnWrite[] = [], raw: RawQuery[] = [], claimed = new Set<string>()
  let stopped = false
  const wanted = (e: Entity) => !o.entity || e.qualified_name === o.entity
  // Innermost first, so a call inside a nested function is attributed to it and not to the function around it.
  for (const fn of [...fns].sort((a, b) => a.end_byte - a.start_byte - (b.end_byte - b.start_byte))) {
    if (o.deadline !== undefined && Date.now() > o.deadline) { stopped = true; break }
    const buffer = fn.hash ? bytes(fn.hash) : undefined
    const text = buffer?.subarray(fn.start_byte, fn.end_byte).toString('utf8') ?? ''
    // The whole file's text, decoded once and only for the checks that need it.
    const whole = () => fn.hash && buffer ? (strings.get(fn.hash) ?? (strings.set(fn.hash, buffer.toString('utf8')), strings.get(fn.hash)!)) : ''
    const siteOf = (index: number) => `${fn.file_id}:${fn.start_byte + Buffer.byteLength(text.slice(0, index))}`
    const where = (index: number): Site => ({ symbol_id: fn.id, qualified_name: fn.qualified_name, path: fn.path, line: fn.start_line + (text.slice(0, index).match(/\n/g)?.length ?? 0) })
    /** Whether the result of the call at `index` is returned whole, directly or through the variable it is assigned to. */
    const returnedAt = (index: number) => {
      // Anchored at a word start: a run of word characters is read once, not from each of its letters (#730).
      const statement = text.slice(0, index).replace(/(?<![\w$])(?:[\w$]+\s*\.\s*)*[\w$]*$/, ''), variable = /\b(\w+)\s*=\s*(?:await\s+)?$/.exec(statement)?.[1]
      return /return\s+(?:await\s+)?$/.test(statement) || (variable !== undefined && new RegExp(`return\\s+${variable}\\s*[;}\\n]`).test(text))
    }
    const colName = (e: Entity, field: string) => e.columns.find((c) => c.field === field)?.column ?? field
    const typeScript = /\.[cm]?[jt]sx?$/.test(fn.path), python = fn.path.endsWith('.py')
    // A repository field is a name annotated `Repository<Entity>` anywhere in the file, such as a constructor parameter property. Read once per file, when a call first needs it.
    const reposOf = () => {
      const key = fn.hash ?? ''
      // `\b` anchors the name at its start, so a long run of word characters (a base64 literal) is not rescanned from each of its letters (#730).
      if (!repoFields.has(key)) repoFields.set(key, new Map([...whole().matchAll(/\b(\w+)\s*:\s*Repository<\s*(\w+)\s*>/g)].map((m) => [m[1]!, m[2]!])))
      return repoFields.get(key)!
    }
    const loops = typeScript ? loopRanges(text) : python ? pyLoopRanges(text) : []
    for (const m of text.matchAll(CALL)) {
      const site = siteOf(m.index)
      if (claimed.has(site)) continue
      const args = balanced(text, m.index + m[0].length - 1), call = m[3]!
      const entityName = m[2] ?? reposOf().get(m[1] ?? '') ?? (/^\(\s*([A-Z]\w*)\s*[,)]/.exec(args)?.[1])
      const entity = entityName ? typeormByName.get(entityName) : undefined
      if (!entity || !wanted(entity)) continue
      const after = text.slice(m.index + m[0].length - 1 + args.length)
      const end = after.search(TERMINAL)
      if (call === 'createQueryBuilder' && end < 0) continue
      const chain = after.slice(0, Math.max(end, 0))
      claimed.add(site)
      const { columns, props } = model.get(entity.id)!
      const select = selected(call, args, chain)
      const loaded = select ? columns.filter((c) => select.includes(c)) : columns
      const read = new Set<string>(), inQuery = new Set<string>()
      for (const r of refs.all(fn.file_id, fn.start_byte, fn.end_byte) as Ref[]) {
        if (!props.has(r.property)) continue
        const d = (r.detail ? JSON.parse(r.detail) : {}) as { access?: string; use?: string }
        // A property used as an object key in options or a where clause is translated to SQL, not read from a loaded row.
        if (d.use === 'property_key') inQuery.add(r.name)
        else if (d.access === 'read') read.add(r.name)
      }
      const returned = returnedAt(m.index)
      // Many rows and no bound: find, findBy and findAndCount without `take`, a query builder ending in getMany without take or limit.
      const unbounded = call === 'createQueryBuilder' ? /getMany/.test(after.slice(end)) && !/\.(?:take|limit)\s*\(/.test(chain) : !/^findOne/.test(call) && !/\btake\s*:/.test(args)
      const unread = loaded.filter((c) => !read.has(c))
      loads.push({
        ...where(m.index), orm: 'typeorm', table: entity.table, entity: entity.qualified_name, call, select,
        loaded, read: loaded.filter((c) => read.has(c)), used_in_query: columns.filter((c) => inQuery.has(c)), unread, returned, over_fetch: !returned && unread.length > 0, reads_tracked: true, in_loop: loops.some(([a, b]) => m.index >= a && m.index < b), unbounded,
        all_columns: false, column_reads: [],
      })
    }
    const found: Found[] = [
      ...(typeScript && prismaByAccessor.size ? prismaFound(text, prismaByAccessor, /\bPrismaClient\b|@prisma\/client/.test(whole())) : []),
      ...(typeScript && typeormByName.size ? typeormWriteFound(text, typeormByName, reposOf()) : []),
      ...(python && pyByName.size ? sqlalchemyFound(text, pyByName, /\b(?:sqlalchemy|sqlmodel|flask_sqlalchemy)\b/.test(whole())) : []),
    ]
    for (const f of found) {
      const site = `${siteOf(f.index)}:${f.kind}:${f.entity.id}:${f.call}`
      if (!wanted(f.entity) || claimed.has(site)) continue
      claimed.add(site)
      if (f.kind === 'load') {
        const select = f.select
        loads.push({
          ...where(f.index), orm: f.entity.orm, table: f.entity.table, entity: f.entity.qualified_name, call: f.call, select: select && select.map((x) => colName(f.entity, x)),
          loaded: (select ?? f.entity.columns.map((c) => c.field)).map((x) => colName(f.entity, x)), read: [], used_in_query: f.used.map((x) => colName(f.entity, x)), unread: [],
          returned: returnedAt(f.index), over_fetch: false, reads_tracked: false, in_loop: loops.some(([a, b]) => f.index >= a && f.index < b), unbounded: f.unbounded ?? false,
          all_columns: false, column_reads: [], ...(f.inferred ? { inferred: true } : {}),
        })
      } else writes.push({ ...where(f.index), orm: f.entity.orm, table: f.entity.table, entity: f.entity.qualified_name, call: f.call, kind: f.write, columns: f.fields.map((x) => colName(f.entity, x)), column_symbols: [], saved: true })
    }
    // A TypeORM property assigned in a function that saves: the resolved writes of the entity's columns.
    if (typeScript && typeormByName.size && /\.save\s*\(/.test(text)) {
      const written = new Map<Entity, Set<string>>()
      for (const r of refs.all(fn.file_id, fn.start_byte, fn.end_byte) as Ref[]) {
        const e = owner.get(r.property)
        const d = (r.detail ? JSON.parse(r.detail) : {}) as { access?: string; use?: string }
        // A key of an object literal is data handed to a call, not a property assigned.
        if (e && wanted(e) && e.columns.some((c) => c.field === r.name) && d.access === 'write' && d.use !== 'property_key') (written.get(e) ?? written.set(e, new Set()).get(e)!).add(r.name)
      }
      for (const [e, names] of written) {
        const first = Math.max(0, Math.min(...[...names].map((n) => text.search(new RegExp(`\\.${n}\\s*=[^=]`)))))
        const site = `${siteOf(first)}:assign:${e.id}`
        if (claimed.has(site)) continue
        claimed.add(site)
        writes.push({ ...where(first), orm: 'typeorm', table: e.table, entity: e.qualified_name, call: 'save', kind: 'assign', columns: [...names].map((n) => colName(e, n)), column_symbols: [], saved: true })
      }
    }
    for (const r of typeScript ? tsRawFound(text, whole()) : python ? pyRawFound(text) : []) {
      const site = `${siteOf(r.index)}:raw`
      if (claimed.has(site) || (o.entity && !r.tables.length)) continue
      claimed.add(site)
      raw.push({ ...where(r.index), api: r.api, op: r.op, tables: r.tables, columns: r.columns, resolved: r.resolved, reason: r.reason })
    }
  }
  const ef = efcoreSites(db, store, entities, o, loads, writes)
  const unmapped_sites = ef.unmapped
  stopped ||= ef.stopped
  // Column symbols are `table.column` fields that a DDL file or migration declares; a table is matched ignoring case, and by its unqualified name only when that is unambiguous.
  const declared = new Map<string, string[]>()
  for (const r of db.prepare("select id, qualified_name from symbol where kind = 'field' and signature like 'column%'").all() as Array<{ id: string; qualified_name: string }>) {
    const lc = r.qualified_name.toLowerCase(), short = lc.split('.').slice(-2).join('.')
    for (const k of new Set([lc, short])) declared.set(k, [...(declared.get(k) ?? []), r.id])
  }
  const columnSymbol = (table: string | null, column: string): string | undefined => {
    if (!table || column === '*') return undefined
    const full = declared.get(`${table}.${column}`.toLowerCase())
    if (full?.length === 1) return full[0]
    const short = declared.get(`${table.split('.').pop()}.${column}`.toLowerCase())
    return short?.length === 1 ? short[0] : undefined
  }
  // What each query reads, named as the database does, linked to a column symbol where one is declared (#612).
  for (const l of loads) {
    l.all_columns = l.select === null
    const via = new Map<string, ColumnRead['via']>()
    for (const [names, how] of [[l.loaded, l.all_columns ? 'all_columns' : 'select'], [l.used_in_query, 'used_in_query']] as const) for (const c of names) via.set(c, [...(via.get(c) ?? []), how])
    l.column_reads = [...via].map(([column, v]) => { const symbol_id = columnSymbol(l.table, column); return { column, via: v, ...(symbol_id ? { symbol_id } : {}) } })
  }
  for (const w of writes) w.column_symbols = w.columns.flatMap((column) => { const symbol_id = columnSymbol(w.table, column); return symbol_id ? [{ column, symbol_id }] : [] })
  for (const r of raw) r.columns = r.columns.map((c) => { const symbol_id = columnSymbol(c.table, c.column); return symbol_id ? { ...c, symbol_id } : c })
  const order = <T extends Site>(a: T, b: T) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)
  return { loads: loads.sort(order), writes: writes.sort(order), raw: raw.sort(order), entities: classes.length, unresolved_sql: raw.filter((r) => !r.resolved).length, unmapped_sites, ...(stopped ? { stopped: true as const } : {}) }
}

/** A column read that code on a resolved path from an endpoint makes through Prisma or SQLAlchemy, whose property reads no compiler resolves (#612). TypeORM and Entity Framework reads reach `get_property_reads` as resolved property references instead. */
export type ReachedColumnRead = { orm: Orm; entity: string; table: string | null; column: string; symbol_id?: string; via: ColumnRead['via']; read_by: string[]; depth: number; inferred: boolean }
export function reachedColumnReads(loads: OrmLoad[], depthOf: Map<string, number>): ReachedColumnRead[] {
  const rows = new Map<string, ReachedColumnRead>()
  for (const l of loads) {
    const depth = depthOf.get(l.symbol_id)
    if (depth === undefined || (l.orm !== 'prisma' && l.orm !== 'sqlalchemy')) continue
    for (const c of l.column_reads) {
      const key = `${l.entity}\0${c.column}`, seen = rows.get(key)
      if (!seen) rows.set(key, { orm: l.orm, entity: l.entity, table: l.table, column: c.column, ...(c.symbol_id ? { symbol_id: c.symbol_id } : {}), via: [...c.via], read_by: [l.qualified_name], depth, inferred: l.inferred === true })
      else {
        for (const v of c.via) if (!seen.via.includes(v)) seen.via.push(v)
        if (!seen.read_by.includes(l.qualified_name) && seen.read_by.length < 5) seen.read_by.push(l.qualified_name)
        seen.depth = Math.min(seen.depth, depth)
        seen.inferred &&= l.inferred === true
      }
    }
  }
  return [...rows.values()].sort((a, b) => (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : a.column < b.column ? -1 : a.column > b.column ? 1 : 0))
}

type EfSite = { detail: string; target: string; byte: number; id: string; qualified_name: string; path: string; hash: string | null }

/** Entity Framework loads and writes the C# adapter recorded (#612, #668): sites of mapped entities only, with the member names it read turned into column names. */
function efcoreSites(db: Database.Database, store: EvidenceStore, entities: Entity[], o: { entity?: string; pathPrefix?: string; deadline?: number }, loads: OrmLoad[], writes: ColumnWrite[]): { unmapped: number; stopped: boolean } {
  const byId = new Map(entities.filter((e) => e.orm === 'efcore' || e.orm === 'linq2db').map((e) => [e.id, e]))
  const rows = db.prepare(`select a.detail, a.target_id as target, a.site_byte as byte, s.id, s.qualified_name, f.path, f.content_hash as hash
    from assertion a join symbol s on s.id = a.source_id join file f on f.id = s.file_id
    where a.type = 'references' and a.origin = 'framework_adapter' and a.resolution = 'resolved' and a.source_kind = 'symbol' and json_extract(a.detail, '$.rule') in ('efcore_site', 'linq2db_site') and f.path like ? escape '\\'`).all(`${escapeLike(o.pathPrefix ?? '')}%`) as EfSite[]
  const texts = new Map<string, Buffer>(), newlines = new Map<string, number[]>()
  /** The byte offsets of a file's line breaks, found once, so a site's line is a search and not a decode of the file up to it (#730). */
  const breaks = (hash: string | null, buffer: Buffer) => {
    const key = hash ?? ''
    if (!newlines.has(key)) { const at: number[] = []; for (let i = buffer.indexOf(10); i >= 0; i = buffer.indexOf(10, i + 1)) at.push(i); newlines.set(key, at) }
    return newlines.get(key)!
  }
  const names = (e: Entity, fields: string[]) => e.columns.filter((c) => fields.includes(c.field)).map((c) => c.column)
  const list = (v: string | undefined) => (v ? (JSON.parse(v) as string[]) : [])
  // A site on an entity no table is mapped to (no DbSet that binds, or by name) cannot be listed: it is counted so the answer can say so.
  let unmapped = 0, stopped = false
  for (const r of rows) {
    if (o.deadline !== undefined && Date.now() > o.deadline) { stopped = true; break }
    const entity = byId.get(r.target)
    if (!entity) { if (!o.entity) unmapped++; continue }
    if (o.entity && entity.qualified_name !== o.entity) continue
    const d = JSON.parse(r.detail) as Record<string, string>
    const buffer = r.hash ? (texts.get(r.hash) ?? (texts.set(r.hash, store.read(r.hash) ?? Buffer.alloc(0)), texts.get(r.hash)!)) : Buffer.alloc(0)
    const site = { symbol_id: r.id, qualified_name: r.qualified_name, path: r.path, line: 1 + lowerBound(breaks(r.hash, buffer), r.byte) }
    if (d.site === 'load') {
      const select = d.select ? names(entity, list(d.select)) : null
      loads.push({
        ...site, orm: entity.orm, table: entity.table, entity: entity.qualified_name, call: d.call!, select, loaded: select ?? entity.columns.map((c) => c.column), read: [], used_in_query: names(entity, list(d.used)), unread: [],
        returned: d.returned === 'true', over_fetch: false, reads_tracked: false, in_loop: d.in_loop === 'true', unbounded: d.unbounded === 'true', all_columns: false, column_reads: [], ...(entity.inferred || d.inferred ? { inferred: true } : {}),
      })
    } else writes.push({ ...site, orm: entity.orm, table: entity.table, entity: entity.qualified_name, call: d.call!, kind: d.kind as WriteKind, columns: names(entity, list(d.columns)), column_symbols: [], saved: d.saved === 'true', ...(entity.inferred || d.inferred ? { inferred: true } : {}) })
  }
  return { unmapped, stopped }
}

/** How many of the sorted `values` are below `x`. */
function lowerBound(values: number[], x: number): number {
  let lo = 0, hi = values.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (values[mid]! < x) lo = mid + 1; else hi = mid }
  return lo
}
