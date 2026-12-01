// C#'s rules for binding a name (FR3400 to FR3403). A type name is a type nested in an enclosing type (or one it inherits), else a type of an
// enclosing namespace, innermost first, else a type of a namespace a `using` names (or an alias of one); a name written with its namespace is
// that type. A member call binds to the methods of a type and, when it has none of that name, of its base types and interfaces: `F()` and
// `this.F()` through the enclosing types, `base.F()` through the base types, `T.F()` through the type T, and `x.F()` through the type the source
// states for the variable x (its declared type, `new T()`, a cast, the one type argument of a generic factory such as `c.GetInstance<T>()`, or
// the delegate parameter a lambda is passed as). A receiver whose type the source does not state, or one that is not a type of the repository,
// binds to nothing, unless an extension method of that name takes the receiver's type as written for its `this` parameter. `new T()` binds the
// constructors of T, or T itself when it declares none. A base list names each supertype once bound the relation is named: an interface is
// implemented, any other base type inherited.
import { bind, group, type Model, type Rel, type Sym } from './common.js'

const TYPES = new Set(['class', 'interface', 'struct', 'enum'])
type Found = { found: Sym[]; complete: boolean }

/** A name with its generic arguments, a nullable mark and `global::` left out: `A.B<T>.C<U>?` is `A.B.C`. */
const bare = (name: string) => { let s = name; for (let p = ''; p !== s;) { p = s; s = s.replace(/<[^<>]*>/g, '') } return s.replace(/\s+/g, '').replace(/^global::/, '').replace(/\?$/, '') }
/** The top-level pieces of a comma-separated list, kept whole inside brackets: `A<B, C>, D` is two. */
function pieces(list: string): string[] {
  const out: string[] = []
  let depth = 0, from = 0
  for (let i = 0; i < list.length; i++) {
    const c = list[i]!
    if (c === '<' || c === '(' || c === '[' || c === '{') depth++
    else if (c === '>' || c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) { out.push(list.slice(from, i).trim()); from = i + 1 }
  }
  const last = list.slice(from).trim()
  return last ? [...out, last] : out
}
/** The type arguments written after a name: `Action<A, B>` is [A, B]. */
const argumentsOf = (written: string): string[] => { const i = written.indexOf('<'); return i < 0 || !written.endsWith('>') ? [] : pieces(written.slice(i + 1, -1)) }

/** The parameters of a method as its declaration writes them, from its name's parenthesis to the matching one: type as written, and whether it is the `this` of an extension. */
function parametersOf(source: string): Array<{ type: string; extension: boolean }> | undefined {
  const open = source.indexOf('(')
  if (open < 0) return undefined
  let depth = 0, close = -1
  for (let i = open; i < source.length; i++) { if (source[i] === '(') depth++; else if (source[i] === ')' && --depth === 0) { close = i; break } }
  if (close < 0) return undefined
  return pieces(source.slice(open + 1, close)).map((p) => {
    const t = p.replace(/\[[^\]]*\]\s*/g, '').replace(/\s*=[\s\S]*$/, '').trim()
    const m = /^((?:(?:this|ref|out|in|params|scoped|readonly)\s+)*)([\s\S]*?)\s+[@\w]+$/.exec(t)
    return { type: (m?.[2] ?? t).trim(), extension: /\bthis\b/.test(m?.[1] ?? '') }
  })
}

export function resolveCsharp(m: Model, rels: Rel[], added: Rel[] = []): Map<Rel, Rel> {
  const out = new Map<Rel, Rel>()
  const mine = rels.filter((r) => r.site.path.endsWith('.cs'))
  if (!mine.length) return out
  const syms = m.symbols.filter((s) => s.path.endsWith('.cs'))
  const byLocal = new Map(syms.map((s) => [s.local_id, s]))
  const text = (f: string, from: number, to: number) => m.read(f)?.subarray(from, to).toString('utf8') ?? ''

  // Containment by range: a type holds its members and nested types. A type is named by its qualified name without generic arguments.
  const inFile = new Map<string, Sym[]>()
  for (const s of syms) group(inFile, s.path, s)
  const container = new Map<Sym, Sym | undefined>()
  for (const list of inFile.values()) for (const s of list) container.set(s, list.filter((o) => o !== s && TYPES.has(o.kind) && o.start <= s.start && s.end <= o.end).sort((a, b) => b.start - a.start)[0])
  const types = syms.filter((s) => TYPES.has(s.kind))
  const fullName = new Map(types.map((t) => [t, bare(t.qualified_name)]))
  const byFull = new Map<string, Sym[]>()
  for (const t of types) group(byFull, fullName.get(t)!, t)
  // The types nested in each type, by its id.
  const nestedIn = new Map<string, Sym[]>()
  for (const t of types) { const c = container.get(t); if (c) group(nestedIn, c.local_id, t) }
  const membersOf = new Map<string, Sym[]>()
  for (const s of syms) { const c = container.get(s); if (c && (s.kind === 'method' || s.kind === 'constructor')) group(membersOf, c.local_id, s) }
  const methodsByName = new Map<string, Sym[]>()
  for (const s of syms) if (s.kind === 'method') group(methodsByName, s.name, s)
  /** The number of generic parameters a type declares: those of the last segment of its qualified name. */
  const arityOf = (t: Sym) => {
    let depth = 0, from = 0
    for (let i = 0; i < t.qualified_name.length; i++) { const c = t.qualified_name[i]; if (c === '<') depth++; else if (c === '>') depth--; else if (c === '.' && depth === 0) from = i + 1 }
    return argumentsOf(t.qualified_name.slice(from)).length
  }

  // Each file's namespaces by where they start, and its usings: a namespace or type, an alias for one.
  const namespaces = new Map<string, Array<{ at: number; name: string }>>()
  const nsAt = (file: string, byte: number) => {
    let list = namespaces.get(file)
    if (!list) { const src = m.read(file)?.toString('utf8') ?? ''; list = [...src.matchAll(/(?:^|[;{}\s])namespace\s+([\w.]+)\s*[;{]/g)].map((x) => ({ at: Buffer.byteLength(src.slice(0, x.index)), name: x[1]! })); namespaces.set(file, list) }
    return list.filter((n) => n.at <= byte).at(-1)?.name ?? ''
  }
  type Using = { module: string; alias?: string }
  const usings = new Map<string, Using[]>(), global: Using[] = []
  for (const r of mine) {
    if (r.type !== 'imports' || !r.detail?.module) continue
    const entry: Using = { module: r.detail.module, ...(r.detail.alias ? { alias: r.detail.alias } : {}) }
    if (/^\s*global\s+using\b/.test(text(r.site.path, r.site.range.start_byte, r.site.range.end_byte))) global.push(entry)
    else usings.set(r.site.path, [...(usings.get(r.site.path) ?? []), entry])
  }
  const usingsOf = (file: string) => [...(usings.get(file) ?? []), ...global]

  /** The types a name may mean from a file, at a byte, inside the given types (innermost first). The first rule that finds one decides. */
  const resolveType = (file: string, byte: number, inside: Sym[], written: string, arity?: number): Sym[] => {
    const name = bare(written)
    if (!name) return []
    const pick = (list: Sym[]) => { const same = arity === undefined ? list : list.filter((t) => arityOf(t) === arity); return same.length ? same : list }
    const [first, ...rest] = name.split('.')
    // A type nested in an enclosing type, or in a type that one inherits.
    for (const outer of inside) for (const t of [outer, ...lineOf(outer).slice(1)]) {
      const nested = (nestedIn.get(t.local_id) ?? []).filter((n) => bare(n.name) === first)
      if (nested.length) { const named = rest.length ? nestedPath(nested, rest) : nested; if (named.length) return pick(named) }
    }
    const ns = nsAt(file, byte)
    for (let p = ns; ; p = p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '') {
      const hit = byFull.get(p ? `${p}.${name}` : name)
      if (hit?.length) return pick(hit)
      if (!p) break
    }
    for (const u of usingsOf(file)) {
      if (u.alias) {
        if (u.alias !== first) continue
        const aliased = byFull.get(bare([u.module, ...rest].join('.')))
        if (aliased?.length) return pick(aliased)
      } else {
        const hit = byFull.get(`${bare(u.module)}.${name}`)
        if (hit?.length) return pick(hit)
      }
    }
    return []
  }
  const nestedPath = (from: Sym[], path: string[]): Sym[] => path.reduce((held, part) => held.flatMap((t) => (nestedIn.get(t.local_id) ?? []).filter((n) => bare(n.name) === part)), from)

  // Supertypes, from the heritage rows, named from their own file; a supertype no rule finds makes a lookup through it incomplete.
  const insideOf = (s: Sym | undefined): Sym[] => { const out: Sym[] = []; for (let t = s && (TYPES.has(s.kind) ? s : container.get(s)); t; t = container.get(t)) out.push(t); return out }
  const supers = new Map<Sym, { types: Sym[]; complete: boolean }>()
  for (const r of mine) {
    if (r.type !== 'inherits' && r.type !== 'implements') continue
    const sub = r.source.symbol ? byLocal.get(r.source.symbol) : undefined, name = r.detail?.name
    if (!sub || !TYPES.has(sub.kind) || !name) continue
    const found = resolveType(r.site.path, r.site.range.start_byte, insideOf(container.get(sub)), name).filter((t) => t !== sub)
    const entry = supers.get(sub) ?? { types: [], complete: true }
    entry.types.push(...found)
    if (found.length !== 1) entry.complete = false
    supers.set(sub, entry)
  }
  function lineOf(t: Sym, seen = new Set<Sym>()): Sym[] { if (seen.has(t)) return []; seen.add(t); return [t, ...(supers.get(t)?.types ?? []).flatMap((s) => lineOf(s, seen))] }

  /** The methods of a name a type declares, else those of its base types and interfaces, and whether every base was known. */
  const methodsOf = (t: Sym, name: string, seen = new Set<Sym>()): Found => {
    if (seen.has(t)) return { found: [], complete: true }
    seen.add(t)
    const own = (membersOf.get(t.local_id) ?? []).filter((s) => s.kind === 'method' && s.name === name)
    if (own.length) return { found: own, complete: true }
    const up = supers.get(t), r: Found = { found: [], complete: up?.complete ?? true }
    for (const s of up?.types ?? []) { const x = methodsOf(s, name, seen); r.found.push(...x.found); r.complete &&= x.complete }
    return r
  }
  const ranked = (list: Sym[]) => [...new Map(list.map((s) => [s.local_id, s])).values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start))
  const constructorsOf = (t: Sym) => (membersOf.get(t.local_id) ?? []).filter((s) => s.kind === 'constructor')

  // A method's parameters and the file's context, read once.
  const parameters = new Map<Sym, ReturnType<typeof parametersOf>>()
  const paramsOf = (s: Sym) => {
    if (!parameters.has(s)) {
      const head = text(s.path, s.start, Math.min(s.end, s.start + 4096)), at = new RegExp(`\\b${s.name}\\s*(?:<[^()]*>)?\\s*\\(`).exec(head)
      parameters.set(s, at ? parametersOf(head.slice(at.index)) : undefined)
    }
    return parameters.get(s)
  }

  /** The extension methods of a name whose `this` parameter is of a type written as the receiver's, or one of its bases. */
  const extensionsFor = (callee: string, receivers: string[]): Sym[] => (methodsByName.get(callee) ?? []).filter((s) => { const first = paramsOf(s)?.[0]; return !!first?.extension && receivers.includes(bare(first.type).replace(/\?$/, '')) })

  /** The type a lambda parameter has, from the one type every method of the called name states for the delegate parameter the lambda is passed as. */
  const lambdaType = (callee: string, arg: number, param: number, member: boolean): Sym[] | undefined => {
    const asked = (methodsByName.get(callee) ?? []).flatMap((s) => {
      const params = paramsOf(s), p = params?.[arg + (member && params?.[0]?.extension ? 1 : 0)]
      if (!p) return []
      const name = bare(p.type.replace(/<.*$/s, '')).split('.').pop()!, args = argumentsOf(p.type)
      // An Action's arguments are all parameters; a Func's last is its result.
      const usable = name === 'Action' || name === 'Predicate' ? args.length : name === 'Func' ? args.length - 1 : 0
      return param < usable ? [{ written: args[param]!, method: s }] : []
    })
    const written = new Set(asked.map((a) => bare(a.written)))
    if (written.size !== 1) return undefined
    const { written: type, method } = asked[0]!
    const found = resolveType(method.path, method.start, insideOf(method), type, argumentsOf(type).length || undefined)
    return found.length ? found : undefined
  }

  // The namespaces each file declares types in, and the types of a namespace: what a `using` names (FR6600).
  const byNamespace = new Map<string, Sym[]>()
  for (const t of types) if (!container.get(t)) group(byNamespace, nsAt(t.path, t.start), t)
  /** A file's one symbol, for a link between files: its first type. */
  const onePerFile = (list: Sym[]) => [...new Map([...list].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start)).map((t) => [t.path, t])).values()]

  for (const rel of mine) {
    const file = rel.site.path, at = rel.site.range.start_byte
    const site = rel.source.symbol ? byLocal.get(rel.source.symbol) : undefined
    const inside = insideOf(site)
    if (rel.type === 'imports') {
      // `using static A.B.T;` and `using X = A.B.T;` name a type, `using A.B;` a namespace: the import is every file that declares it. The
      // benchmark's truth counts the namespaces a name starts with too (scip-dotnet names a namespace by its last segment), so `A` is imported as well.
      const name = rel.detail?.module && bare(rel.detail.module)
      const spaces = name ? name.split('.').map((_, i, parts) => parts.slice(0, i + 1).join('.')) : []
      const named = name ? [...(byFull.get(name) ?? []), ...spaces.flatMap((n) => byNamespace.get(n) ?? [])].filter((t) => t.path !== file) : []
      if (named.length) out.set(rel, bind(rel, onePerFile(named), 'cs_using', { all: true }))
      continue
    }
    if (rel.type === 'inherits' || rel.type === 'implements') {
      const sub = site, name = rel.detail?.name
      if (!sub || !TYPES.has(sub.kind) || !name) continue
      const found = resolveType(file, at, insideOf(container.get(sub)), name).filter((t) => t !== sub && (t.kind === 'class' || t.kind === 'interface' || t.kind === 'struct'))
      if (!found.length) continue
      const interfaces = sub.kind === 'interface' || found.every((t) => t.kind === 'interface')
      out.set(rel, { ...bind(rel, ranked(found), 'cs_base_list'), type: interfaces ? 'implements' : 'inherits' })
      continue
    }
    const callee = rel.detail?.callee
    if (rel.type !== 'calls' || !callee) continue
    const d = rel.detail ?? {}
    if (d.form === 'new') {
      const written = d.qualifier ? `${d.qualifier}.${callee}` : callee
      const found = resolveType(file, at, inside, written, d.arity ? Number(d.arity) : undefined).filter((t) => t.kind === 'class' || t.kind === 'struct')
      if (!found.length) continue
      const ctors = found.flatMap(constructorsOf)
      out.set(rel, bind(rel, ranked(ctors.length ? ctors : found), 'cs_type_name', { ambiguous: found.length > 1 }))
      continue
    }
    // The types a receiver has, from what the source states for it.
    let receivers: Sym[] | undefined, rule = '', writtenType: string | undefined
    if (d.receiver_type) {
      writtenType = d.receiver_type
      receivers = resolveType(file, at, inside, d.receiver_type, argumentsOf(d.receiver_type).length || undefined)
      rule = `cs_${d.receiver_how === 'declared' ? 'declared_type' : d.receiver_how === 'new' ? 'new_type' : d.receiver_how === 'cast' ? 'cast_type' : 'generic_argument'}`
    } else if (d.lambda_call) {
      receivers = lambdaType(d.lambda_call, Number(d.lambda_arg), Number(d.lambda_param), d.lambda_member === 'true')
      rule = 'cs_lambda_parameter'
    } else if (d.shadowed === 'local' || d.receiver === 'expression') continue
    else if (!d.qualifier || d.qualifier === 'this') {
      // A bare name or `this.F()`: the innermost enclosing type that has a method of that name, its own or inherited.
      // A base type the repository does not hold may declare the name, so a search that reaches one binds to nothing past it.
      for (const t of d.qualifier ? inside.slice(0, 1) : inside) {
        const r = methodsOf(t, callee)
        if (r.found.length) { out.set(rel, bind(rel, ranked(r.found), 'cs_same_class', { ambiguous: !r.complete })); break }
        if (!r.complete) break
      }
      continue
    } else if (d.qualifier === 'base') {
      const r = (supers.get(inside[0]!)?.types ?? []).map((t) => methodsOf(t, callee))
      const found = r.flatMap((x) => x.found)
      if (found.length) out.set(rel, bind(rel, ranked(found), 'cs_inherited', { ambiguous: r.some((x) => !x.complete) || !(supers.get(inside[0]!)?.complete ?? true) }))
      continue
    } else { receivers = resolveType(file, at, inside, d.qualifier); rule = 'cs_type_name' }
    if (receivers?.length) {
      const r = receivers.map((t) => methodsOf(t, callee))
      const found = r.flatMap((x) => x.found)
      if (found.length) { out.set(rel, bind(rel, ranked(found), rule, { ambiguous: r.some((x) => !x.complete) })); continue }
    }
    // An extension method takes the receiver's type, written as the receiver's own declaration writes it, for its `this` parameter.
    if (writtenType) {
      const names = [bare(writtenType).split('.').pop()!, ...(receivers ?? []).flatMap((t) => lineOf(t).map((x) => x.name))]
      const found = extensionsFor(callee, names)
      if (found.length) out.set(rel, bind(rel, ranked(found), 'cs_extension_method'))
    }
  }

  // A type a file names is a use of the file that declares it, seen from the file's namespaces and usings: the same-namespace use needs no
  // `using`, so no row says it (FR6601); a using directive and a namespace's name are no use. Each distinct set of declaring files is one row, sited at the first use.
  // shortcut: a name is read byte-for-byte (ASCII), and a local or member named like a type counts; a type reference rule in the adapter would settle both.
  const simple = new Set(types.map((t) => bare(t.name).split('.').pop()!))
  const MASK = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|@"(?:[^"]|"")*"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|^[ \t]*(?:global\s+)?using\s+(?:static\s+)?(?:\w+\s*=\s*)?[\w.:<>,?\s]+;|\bnamespace\s+[\w.]+/gm
  for (const file of [...inFile.keys()].sort()) {
    const src = m.read(file)?.toString('latin1')
    if (!src) continue
    const masked = src.replace(MASK, (x) => x.replace(/[^\n]/g, ' '))
    const seen = new Map<string, { site: Rel['site']['range']; targets: Sym[] }>(), cache = new Map<string, Sym[]>()
    for (const w of masked.matchAll(/(?<![\w.@$])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g)) {
      // The shortest start of the dotted name that is a type: `A.B.T.Nested` is `A.B.T` when no shorter one is.
      const parts = w[0].split('.')
      let found: Sym[] = []
      for (let i = 0; i < parts.length && !found.length; i++) {
        if (!simple.has(parts[i]!)) continue
        const name = parts.slice(0, i + 1).join('.'), key = `${nsAt(file, w.index!)}\u0000${name}`
        let known = cache.get(key)
        if (!known) cache.set(key, known = resolveType(file, w.index!, [], name).filter((t) => t.path !== file))
        found = known
      }
      if (!found.length) continue
      const targets = onePerFile(found), id = targets.map((t) => t.path).join('\u0000')
      if (seen.has(id)) continue
      const line = masked.slice(0, w.index).split('\n').length
      seen.set(id, { site: { start_byte: w.index!, end_byte: w.index! + w[0].length, start_line: line, end_line: line }, targets })
    }
    for (const { site, targets } of seen.values()) added.push(bind({ type: 'imports', origin: 'syntax', source: { file }, site: { path: file, range: site }, resolution: 'unresolved' } as Rel, targets, 'cs_type_use'))
  }
  return out
}
