// ORM load versus read (#98, FR2170 to FR2174): for each TypeORM query call in a function, the entity columns it loads, set against the
// entity properties that same function then reads. The load side is read from the captured source by pattern; the read side is the
// resolved `references` the adapter recorded. A wide entity loaded whole and barely read is over-fetching.
import type Database from 'better-sqlite3'
import type { EvidenceStore } from '../evidence/store.js'

export type OrmLoad = {
  symbol_id: string; qualified_name: string; path: string; line: number
  entity: string; call: string; select: string[] | null
  loaded: string[]; read: string[]; used_in_query: string[]; unread: string[]; returned: boolean; over_fetch: boolean
  /** The call sits inside a loop or an iteration callback of its function (#613). */
  in_loop: boolean
  /** The call loads many rows (find, findBy, getMany) with no take or limit (#613). */
  unbounded: boolean
}
type Fn = { id: string; qualified_name: string; path: string; file_id: string; hash: string | null; start_byte: number; end_byte: number; start_line: number }

const COLUMN = /@(?:Primary(?:Generated)?Column|Column|(?:Create|Update|Delete)DateColumn|VersionColumn)\b/
// A repository or manager find, or a query builder: `repo.find(`, `getRepository(E).find(`, `manager.find(E,` or `repo.createQueryBuilder(`.
const CALL = /(?:\b(\w+)|getRepository\(\s*(\w+)\s*\))\s*\.\s*(find\w*|createQueryBuilder)\s*\(/g
// A query builder only loads rows at one of these; `.select('p.id')` narrows it.
const TERMINAL = /\.(?:getMany|getOne|getManyAndCount|getOneOrFail)\s*\(/

/** The text from the `(` at `open` to its closing `)`, or to the end when unbalanced. Quotes are not skipped (shortcut: a bracket inside a string in the options can end it early). */
function balanced(text: string, open: number): string {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) return text.slice(open, i + 1)
  }
  return text.slice(open)
}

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

export function ormLoads(db: Database.Database, store: EvidenceStore, o: { entity?: string; pathPrefix?: string }): { loads: OrmLoad[]; entities: number } {
  const classes = db.prepare("select s.id, s.name, s.qualified_name from symbol s where s.id in (select src from edge where type = 'maps_to' and resolution = 'resolved')").all() as Array<{ id: string; name: string; qualified_name: string }>
  if (!classes.length) return { loads: [], entities: 0 }
  const byName = new Map(classes.map((c) => [c.name, c]))
  const supers = db.prepare("select dst from edge where src = ? and type = 'inherits' and resolution = 'resolved'")
  const members = db.prepare("select id, name, start_byte, end_byte, file_id from symbol where kind in ('property', 'field') and qualified_name like ? escape '\\'")
  /** Column names of an entity and of the entity classes it extends, with the property ids that carry them. */
  const model = new Map<string, { columns: string[]; props: Set<string> }>()
  for (const c of classes) {
    const columns: string[] = [], props = new Set<string>(), seen = new Set<string>()
    for (let todo = [c.id]; todo.length;) {
      const id = todo.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      const qn = (db.prepare('select qualified_name from symbol where id = ?').get(id) as { qualified_name: string }).qualified_name
      for (const m of members.all(`${qn.replace(/[\\%_]/g, (x) => `\\${x}`)}.%`) as Array<{ id: string; name: string; start_byte: number; end_byte: number; file_id: string }>) {
        if (m.name.includes('.')) continue
        props.add(m.id)
        const f = db.prepare('select content_hash from file where id = ?').get(m.file_id) as { content_hash: string | null }
        // The span of a property includes its decorators.
        if (f.content_hash && COLUMN.test(store.read(f.content_hash)?.subarray(m.start_byte, m.end_byte).toString('utf8') ?? '') && !columns.includes(m.name)) columns.push(m.name)
      }
      todo.push(...(supers.all(id) as Array<{ dst: string }>).map((r) => r.dst))
    }
    model.set(c.id, { columns, props })
  }
  const fns = (db.prepare(`select s.id, s.qualified_name, f.path, s.file_id, f.content_hash as hash, s.start_byte, s.end_byte, s.start_line from symbol s join file f on f.id = s.file_id
    where s.kind in ('function', 'method') and f.path like ? escape '\\' order by f.path, s.start_byte`).all(`${(o.pathPrefix ?? '').replace(/[\\%_]/g, (x) => `\\${x}`)}%`) as Fn[])
  const refs = db.prepare(`select p.id as property, p.name, a.detail from assertion a join symbol src on src.id = a.source_id join symbol p on p.id = a.target_id
    where a.type = 'references' and a.resolution = 'resolved' and p.kind in ('property', 'field') and src.file_id = ? and src.start_byte >= ? and src.end_byte <= ?`)
  const loads: OrmLoad[] = [], claimed = new Set<string>(), fileText = new Map<string, string>()
  // Innermost first, so a call inside a nested function is attributed to it and not to the function around it.
  for (const fn of [...fns].sort((a, b) => a.end_byte - a.start_byte - (b.end_byte - b.start_byte))) {
    const whole = fn.hash ? (fileText.get(fn.hash) ?? (fileText.set(fn.hash, store.read(fn.hash)?.toString('utf8') ?? ''), fileText.get(fn.hash)!)) : ''
    const text = Buffer.from(whole).subarray(fn.start_byte, fn.end_byte).toString('utf8')
    // A repository field is a name annotated `Repository<Entity>` anywhere in the file, such as a constructor parameter property.
    const loops = loopRanges(text)
    const repos = new Map([...whole.matchAll(/(\w+)\s*:\s*Repository<\s*(\w+)\s*>/g)].map((m) => [m[1]!, m[2]!]))
    for (const m of text.matchAll(CALL)) {
      const site = `${fn.file_id}:${fn.start_byte + Buffer.byteLength(text.slice(0, m.index))}`
      if (claimed.has(site)) continue
      const args = balanced(text, m.index + m[0].length - 1), call = m[3]!
      const entityName = m[2] ?? repos.get(m[1] ?? '') ?? (/^\(\s*([A-Z]\w*)\s*[,)]/.exec(args)?.[1])
      const entity = entityName ? byName.get(entityName) : undefined
      if (!entity || (o.entity && entity.qualified_name !== o.entity)) continue
      const after = text.slice(m.index + m[0].length - 1 + args.length)
      const end = after.search(TERMINAL)
      if (call === 'createQueryBuilder' && end < 0) continue
      const chain = after.slice(0, Math.max(end, 0))
      claimed.add(site)
      const { columns, props } = model.get(entity.id)!
      const select = selected(call, args, chain)
      const loaded = select ? columns.filter((c) => select.includes(c)) : columns
      const read = new Set<string>(), inQuery = new Set<string>()
      for (const r of refs.all(fn.file_id, fn.start_byte, fn.end_byte) as Array<{ property: string; name: string; detail: string | null }>) {
        if (!props.has(r.property)) continue
        const d = (r.detail ? JSON.parse(r.detail) : {}) as { access?: string; use?: string }
        // A property used as an object key in options or a where clause is translated to SQL, not read from a loaded row.
        if (d.use === 'property_key') inQuery.add(r.name)
        else if (d.access === 'read') read.add(r.name)
      }
      const before = text.slice(0, m.index), statement = before.replace(/(?:[\w$]+\s*\.\s*)*$/, ''), variable = /(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?$/.exec(statement)?.[1]
      // A loaded value handed back whole is read by the caller, which this does not follow.
      const returned = /return\s+(?:await\s+)?$/.test(statement) || (variable !== undefined && new RegExp(`return\\s+${variable}\\s*[;}\\n]`).test(text))
      // Many rows and no bound: find, findBy and findAndCount without `take`, a query builder ending in getMany without take or limit.
      const unbounded = call === 'createQueryBuilder' ? /getMany/.test(after.slice(end)) && !/\.(?:take|limit)\s*\(/.test(chain) : !/^findOne/.test(call) && !/\btake\s*:/.test(args)
      const unread = loaded.filter((c) => !read.has(c))
      loads.push({
        symbol_id: fn.id, qualified_name: fn.qualified_name, path: fn.path, line: fn.start_line + (before.match(/\n/g)?.length ?? 0), entity: entity.qualified_name, call, select,
        loaded, read: loaded.filter((c) => read.has(c)), used_in_query: columns.filter((c) => inQuery.has(c)), unread, returned, over_fetch: !returned && unread.length > 0, in_loop: loops.some(([a, b]) => m.index >= a && m.index < b), unbounded,
      })
    }
  }
  return { loads: loads.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)), entities: classes.length }
}
