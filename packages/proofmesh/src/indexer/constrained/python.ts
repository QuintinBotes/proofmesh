// Python's rules for binding a name without Pyright (FR6300 to FR6305; PROOFMESH_PYRIGHT=off). A name is looked up as Python looks it
// up from the file: a local or parameter first, then the module's own definitions and the names its imports bind (`import a.b as c`,
// `from . import m`, `from .m import f as g`, followed through the from-imports and star imports of a package that re-exports it), and
// a `self.x`, a variable or a parameter by the one class its annotation or constructor call gives it (`self.x: T`, `self.x = T(...)`,
// `x: T`, `x = T()`, `with T() as x`, `-> T`). `f()` binds a function or, as an instantiation, a
// class; `m.f()` a function of an imported module; `x.f()` the methods of that class and the classes it inherits from, `super().f()`
// those of its parents; a base class and a use of a class name bind the class. A call on any other value binds to nothing. A call
// the rules bind across directories is kept only when the file imports a file of the target's directory, as a Python file must.
import path from 'node:path'
import { bind, callForm, group, type Model, type Rel, type Sym } from './common.js'

type Binding = { path: string } | { from: string; name: string }
type Imports = { names: Map<string, Binding>; stars: string[] }
type Val = { module: string } | { classes: Sym[]; rule: string } | undefined
type Chain = Array<{ name: string; call: boolean }>
type Scope = { file: string; fn?: Sym; cls?: Sym }

const isPy = (p: string) => /\.pyi?$/.test(p)
const modOf = (p: string) => p.replace(/\.pyi?$/, '')
const up = (d: string) => (d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '')
const join = (...parts: string[]) => parts.filter(Boolean).join('/')
const decl = (s: Sym) => s.kind === 'class' || s.kind === 'function'
/** The classes of one name, with the rule that found them. */
const classes = (list: Sym[], rule: string): Val => (list.length ? { classes: list, rule } : undefined)

/** `a.b(x).c` as its names and whether each is called; undefined for any other expression (an index, an operator, a literal). */
export function chainOf(expr: string): Chain | undefined {
  const s = expr.trim(), head = /^[A-Za-z_]\w*/.exec(s)
  if (!head) return undefined
  const out: Chain = [{ name: head[0], call: false }]
  for (let i = head[0].length; i < s.length;) {
    if (s[i] === '(') {
      let depth = 0, j = i
      for (; j < s.length; j++) { if (s[j] === '(') depth++; else if (s[j] === ')' && --depth === 0) break }
      if (depth) return undefined
      out.at(-1)!.call = true; i = j + 1
    } else {
      const next = /^\.\s*([A-Za-z_]\w*)/.exec(s.slice(i))
      if (!next) return undefined
      out.push({ name: next[1]!, call: false }); i += next[0].length
    }
  }
  return out
}

/** The parameters of the `def` that starts at a text offset: name and annotation (or none), and the return annotation. */
function signatureAt(text: string, at: number): { params: Array<{ name: string; ann?: string }>; ret?: string } {
  const open = text.indexOf('(', at)
  if (open < 0) return { params: [] }
  let depth = 0, close = open, piece = '', skip = ''
  const pieces: string[] = []
  for (; close < text.length; close++) {
    const c = text[close]!
    if (skip) { piece += c; if (c === skip && text[close - 1] !== '\\') skip = ''; continue }
    if (c === '"' || c === "'") { skip = c; piece += c; continue }
    if ('([{'.includes(c)) { if (depth++) piece += c; continue }
    if (')]}'.includes(c)) { if (--depth === 0) break; piece += c; continue }
    if (c === ',' && depth === 1) { pieces.push(piece); piece = ''; continue }
    piece += c
  }
  pieces.push(piece)
  const params = pieces.flatMap((p) => { const m = /^\s*\*{0,2}(\w+)\s*(?::\s*([^=]+?))?\s*(?:=[\s\S]*)?$/.exec(p.replace(/#[^\n]*/g, '')); return m ? [{ name: m[1]!, ...(m[2] ? { ann: m[2].trim() } : {}) }] : [] })
  const ret = /^\s*->\s*([\s\S]+?)\s*:/.exec(text.slice(close + 1, close + 400))?.[1]
  return { params, ...(ret ? { ret: ret.trim() } : {}) }
}

export function resolvePython(m: Model, rels: Rel[]): Map<Rel, Rel> {
  const out = new Map<Rel, Rel>()
  const mine = rels.filter((r) => isPy(r.site.path))
  if (!mine.length) return out
  const syms = m.symbols.filter((s) => isPy(s.path))
  const byLocal = new Map(syms.map((s) => [s.local_id, s]))
  const byQualified = new Map<string, Sym[]>()
  for (const s of syms) group(byQualified, s.qualified_name, s)
  const files = new Set(syms.filter((s) => s.kind === 'module').map((s) => s.path))
  const dirs = new Set<string>()
  for (const f of files) for (let d = up(f); d && !dirs.has(d); d = up(d)) dirs.add(d)
  const srcLayout = [...files].some((f) => f.startsWith('src/'))
  const text = (f: string, from: number, to: number) => m.read(f)?.subarray(from, to).toString('utf8') ?? ''
  const whole = (s: Sym) => text(s.path, s.start, s.end)

  // ---- Modules and imports ----
  const fileFor = (p: string) => [`${p}.py`, `${p}.pyi`, `${p}/__init__.py`, `${p}/__init__.pyi`].find((c) => files.has(c))
  const exists = (p: string) => !!fileFor(p) || dirs.has(p)
  /** The path prefix a module name stands for from a file: relative to the file's package, else from the root, the source folder or the file's own directory. */
  const modulePath = (from: string, level: number, dotted: string): string | undefined => {
    const parts = dotted.split('.').filter(Boolean)
    if (level) { let base = up(from); for (let i = 1; i < level; i++) base = up(base); return join(base, ...parts) }
    for (const root of ['', ...(srcLayout ? ['src'] : []), up(from)]) { const p = join(root, ...parts); if (exists(p)) return p }
    return undefined
  }
  const imports = new Map<string, Imports>()
  const importsOf = (file: string): Imports => {
    let r = imports.get(file)
    if (r) return r
    r = { names: new Map(), stars: [] }
    const src = m.read(file)?.toString('utf8') ?? ''
    for (const x of src.matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|(?:[^\n\\]|\\\n)*)/gm)) {
      const p = modulePath(file, x[1]!.length, x[2]!)
      if (p === undefined) continue
      for (const item of x[3]!.replace(/#[^\n]*/g, '').replace(/[()\\\n]/g, ' ').split(',')) {
        const c = /^\s*(\*|\w+)(?:\s+as\s+(\w+))?\s*$/.exec(item)
        if (!c) continue
        if (c[1] === '*') r.stars.push(p); else r.names.set(c[2] ?? c[1]!, { from: p, name: c[1]! })
      }
    }
    for (const x of src.matchAll(/^[ \t]*import[ \t]+([^\n#;]+)/gm)) {
      for (const item of x[1]!.split(',')) {
        const c = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(item)
        if (!c) continue
        const full = modulePath(file, 0, c[1]!), root = modulePath(file, 0, c[1]!.split('.')[0]!)
        if (c[2] && full !== undefined) r.names.set(c[2], { path: full })
        else if (!c[2] && root !== undefined) r.names.set(c[1]!.split('.')[0]!, { path: root })
      }
    }
    imports.set(file, r)
    return r
  }
  /** The classes and functions a module declares at its top level or re-exports through its from-imports. */
  const exported = (file: string | undefined, name: string, depth = 5): Sym[] => {
    if (!file) return []
    const own = (byQualified.get(`${modOf(file)}:${name}`) ?? []).filter(decl)
    if (own.length || !depth) return own
    const { names, stars } = importsOf(file), b = names.get(name)
    if (b && 'from' in b) return exported(fileFor(b.from), b.name, depth - 1)
    for (const s of stars) { const r = exported(fileFor(s), name, depth - 1); if (r.length) return r }
    return []
  }
  type Target = { syms: Sym[]; rule: string } | { module: string } | undefined
  const lookup = (file: string, name: string): Target => {
    const top = (byQualified.get(`${modOf(file)}:${name}`) ?? []).filter(decl)
    if (top.length) return { syms: top, rule: 'python_same_module' }
    const { names, stars } = importsOf(file), b = names.get(name)
    if (b) {
      if ('path' in b) return { module: b.path }
      const found = exported(fileFor(b.from), b.name)
      if (found.length) return { syms: found, rule: 'python_import' }
      return exists(join(b.from, b.name)) ? { module: join(b.from, b.name) } : undefined
    }
    for (const s of stars) { const r = exported(fileFor(s), name); if (r.length) return { syms: r, rule: 'python_import' } }
    return undefined
  }
  /** The directories of the files a file imports: a call into another directory is kept only when the file imports something there. */
  const reach = new Map<string, Set<string>>()
  const reaches = (file: string, target: Sym) => {
    let d = reach.get(file)
    if (!d) {
      const { names, stars } = importsOf(file)
      d = new Set([up(file), ...stars.flatMap((s) => fileFor(s) ?? []).map(up), ...[...names.values()].flatMap((b) => ('path' in b ? [b.path] : [b.from, join(b.from, b.name)]).flatMap((p) => fileFor(p) ?? [])).map(up)])
      reach.set(file, d)
    }
    return d.has(up(target.path))
  }

  // ---- Classes and their parents ----
  const classOf = (s: Sym | undefined): Sym | undefined => {
    if (!s) return undefined
    if (s.kind === 'class') return s
    const [mod, chain = ''] = s.qualified_name.split(':'), parts = chain.split('.')
    for (let n = parts.length - 1; n > 0; n--) { const c = (byQualified.get(`${mod}:${parts.slice(0, n).join('.')}`) ?? []).find((x) => x.kind === 'class'); if (c) return c }
    return undefined
  }
  const dottedType = (file: string, name: string): Sym[] => {
    const chain = chainOf(name)
    if (!chain || chain.some((c) => c.call)) return []
    const v = valueOf({ file }, chain)
    return v && 'classes' in v ? v.classes.filter((s) => s.kind === 'class') : []
  }
  /** The class an annotation names: `T`, `m.T`, `"T"`, `Optional[T]`, `T | None`, `Union[T, None]`, `T[int]`; any other type gives none. */
  const annotated = (file: string, ann: string | undefined): Sym[] => {
    let a = (ann ?? '').trim().replace(/^(['"])(.*)\1$/, '$2')
    for (let again = true; again;) {
      again = false
      const w = /^(?:[\w.]+\.)?(?:Optional|Union|Annotated)\[([\s\S]*)\]$/.exec(a)
      if (w) { a = w[1]!.split(',')[0]!.trim(); again = true }
    }
    const parts = a.split('|').map((x) => x.trim()).filter((x) => x !== 'None')
    if (parts.length !== 1) return []
    return dottedType(file, parts[0]!.replace(/\[[\s\S]*$/, '').replace(/^(['"])(.*)\1$/, '$2'))
  }
  const supers = new Map<Sym, { types: Sym[]; complete: boolean }>()
  function lookupRule(file: string, name: string) { const t = lookup(file, name.split('.')[0]!); return t && 'syms' in t ? t.rule : 'python_import' }
  const lineOf = (c: Sym, seen = new Set<Sym>()): Sym[] => { if (seen.has(c)) return []; seen.add(c); return [c, ...(supers.get(c)?.types ?? []).flatMap((s) => lineOf(s, seen))] }
  /** The methods a class declares or inherits by a name, and whether every parent was known. */
  const methodsOf = (c: Sym, name: string, seen = new Set<Sym>()): { found: Sym[]; complete: boolean } => {
    if (seen.has(c)) return { found: [], complete: true }
    seen.add(c)
    const own = (byQualified.get(`${c.qualified_name}.${name}`) ?? []).filter((s) => s.kind === 'method')
    if (own.length) return { found: own, complete: true }
    const sup = supers.get(c), r = { found: [] as Sym[], complete: sup?.complete ?? true }
    for (const s of sup?.types ?? []) { const x = methodsOf(s, name, seen); r.found.push(...x.found); r.complete &&= x.complete }
    return r
  }

  // ---- What a class's attributes and a function's variables are ----
  const same = (a: Sym[], b: Sym[]) => a.length === b.length && a.every((s) => b.includes(s))
  const merge = (found: Sym[][]): Sym[] | undefined => (found[0]?.length && found.every((f) => same(f, found[0]!)) ? found[0] : undefined)
  type Typed = { found: Sym[] | undefined; rule: string }
  const attributes = new Map<Sym, Map<string, Typed>>()
  /** `x: T` in the class body, `self.x: T`, and `self.x = T(...)` or `self.x = p` for an annotated parameter `p`: the class of each attribute the class's own text types. */
  const attributesOf = (c: Sym): Map<string, Typed> => {
    let r = attributes.get(c)
    if (r) return r
    r = new Map()
    attributes.set(c, r)
    const body = whole(c), file = c.path, scope: Scope = { file, cls: c }
    const lines = body.split('\n').slice(1).filter((l) => l.trim() && !/^\s*#/.test(l)), indent = Math.min(...lines.map((l) => /^\s*/.exec(l)![0].length))
    const annotatedFound = new Map<string, Sym[][]>(), assigned = new Map<string, Array<{ v: Sym[] | undefined; param: boolean }>>()
    for (const x of body.matchAll(/^([ \t]*)(\w+)[ \t]*:[ \t]*([^=\n]+?)[ \t]*(?:=[^\n]*)?$/gm)) if (x[1]!.length === indent && !/^(def|class|return|if|else|elif|for|while|try|except|with|lambda)$/.test(x[2]!)) group2(annotatedFound, x[2]!, annotated(file, x[3]))
    const defs = [...body.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+\w+[ \t]*\(/gm)].map((x) => ({ at: x.index!, ...signatureAt(body, x.index!) }))
    for (const x of body.matchAll(/^[ \t]*self\.(\w+)[ \t]*(?::[ \t]*([^=\n]+?))?[ \t]*=(?!=)[ \t]*([^\n]*)/gm)) {
      const [, name, ann, rhs] = x, def = defs.filter((d) => d.at < x.index!).at(-1)
      if (ann) { group2(annotatedFound, name!, annotated(file, ann)); continue }
      const param = /^(\w+)\s*(?:#.*)?$/.exec(rhs!.trim())?.[1], p = param ? def?.params.find((q) => q.name === param) : undefined
      const v = p ? annotated(file, p.ann) : /^None\b/.test(rhs!.trim()) ? undefined : evaluated(scope, rhs!)
      if (!/^None\b/.test(rhs!.trim())) { const list = assigned.get(name!) ?? []; list.push({ v: v?.length ? v : undefined, param: !!p }); assigned.set(name!, list) }
    }
    for (const [name, found] of annotatedFound) r.set(name, { found: merge(found), rule: 'python_declared_type' })
    for (const [name, found] of assigned) if (!r.has(name)) r.set(name, { found: found.every((x) => x.v) ? merge(found.map((x) => x.v!)) : undefined, rule: found.every((x) => x.param) ? 'python_declared_type' : 'python_constructor_assignment' })
    return r
  }
  function group2<T>(map: Map<string, T[]>, k: string, v: T) { const list = map.get(k); if (list) list.push(v); else map.set(k, [v]) }
  /** The class of an attribute: the nearest class of the line that types it. */
  const attributeOf = (c: Sym, name: string): Typed | undefined => { for (const t of lineOf(c)) { const a = attributesOf(t); if (a.has(name)) return a.get(name) } return undefined }

  const scopes = new Map<Sym, Map<string, { found: Sym[] | undefined; rule: string }>>()
  /** The class of an expression a variable is assigned: a constructor call or a call of a function with a return annotation. */
  function evaluated(scope: Scope, expr: string): Sym[] | undefined {
    const chain = chainOf(expr.replace(/\s+#.*$/, ''))
    const v = chain ? valueOf(scope, chain) : undefined
    return v && 'classes' in v ? v.classes : undefined
  }
  /** What the parameters and assignments of a function (or of a module's top level) say about each name they bind; `found` undefined when the name is bound but no one class is known. */
  const variablesOf = (fn: Sym): Map<string, { found: Sym[] | undefined; rule: string }> => {
    let r = scopes.get(fn)
    if (r) return r
    r = new Map()
    scopes.set(fn, r)
    const body = whole(fn), file = fn.path, moduleLevel = fn.kind === 'module', scope: Scope = { file, fn: moduleLevel ? undefined : fn, cls: classOf(fn) }
    const found = new Map<string, { sets: Array<Sym[] | undefined>; ann?: Sym[]; rule: string }>()
    const entry = (name: string, rule: string) => { let e = found.get(name); if (!e) found.set(name, (e = { sets: [], rule })); return e }
    if (!moduleLevel) {
      for (const p of signatureAt(body, 0).params) {
        if (p.name === 'self' || p.name === 'cls') continue
        entry(p.name, 'python_declared_type').ann = annotated(file, p.ann)
      }
    }
    const indent = moduleLevel ? '' : '[ \\t]+'
    for (const x of body.matchAll(new RegExp(String.raw`^${indent}(\w+)[ \t]*(?::[ \t]*([^=\n]+?))?[ \t]*=(?!=)[ \t]*([^\n]*)`, 'gm'))) {
      const [, name, ann, rhs] = x
      if (ann) { const e = entry(name!, 'python_declared_type'); e.ann = annotated(file, ann); e.rule = 'python_declared_type' }
      else if (!/^None\b/.test(rhs!.trim())) entry(name!, 'python_constructor_assignment').sets.push(evaluated(scope, rhs!))
    }
    for (const x of body.matchAll(new RegExp(String.raw`^${moduleLevel ? '' : '[ \\t]*'}(?:async[ \t]+)?with[ \t]+([^\n]*?)[ \t]+as[ \t]+(\w+)[ \t]*[:,)]`, 'gm'))) entry(x[2]!, 'python_constructor_assignment').sets.push(evaluated(scope, x[1]!))
    for (const [name, e] of found) {
      const typed = e.ann?.length ? e.ann : e.sets.length && e.sets.every(Boolean) ? merge(e.sets as Sym[][]) : undefined
      r.set(name, { found: typed, rule: e.ann?.length ? e.rule : 'python_constructor_assignment' })
    }
    return r
  }
  const functionsAround = (s: Sym | undefined): Sym[] => {
    const out: Sym[] = []
    for (let cur = s; cur && cur.kind !== 'module';) {
      if (cur.kind === 'function' || cur.kind === 'method') out.push(cur)
      const [mod, chain = ''] = cur.qualified_name.split(':'), parts = chain.split('.')
      cur = parts.length > 1 ? (byQualified.get(`${mod}:${parts.slice(0, -1).join('.')}`) ?? [])[0] : undefined
    }
    return out
  }
  const moduleOfFile = new Map(syms.filter((s) => s.kind === 'module').map((s) => [s.path, s]))
  /** A variable's binding in the innermost function that binds it, else at the module's top level; null when no scope here binds the name. */
  const local = (scope: Scope, name: string) => {
    for (const fn of functionsAround(scope.fn)) { const v = variablesOf(fn).get(name); if (v) return v }
    const mod = moduleOfFile.get(scope.file)
    return mod ? variablesOf(mod).get(name) ?? null : null
  }
  // ---- Values ----
  const returned = (fn: Sym): Sym[] => { const ret = signatureAt(whole(fn), 0).ret; return ret ? annotated(fn.path, ret) : [] }
  const busy = new Set<string>()
  /** What a chain of names stands for from a scope: a module, or the classes whose instances or members it is. */
  function valueOf(scope: Scope, chain: Chain): Val {
    const [head, ...rest] = chain
    if (!head) return undefined
    const key = `${scope.file}\n${scope.fn?.local_id ?? ''}\n${chain.map((c) => c.name + (c.call ? '()' : '')).join('.')}`
    if (busy.has(key)) return undefined
    busy.add(key)
    try {
      let v: Val
      const self = scope.cls ?? classOf(scope.fn)
      if ((head.name === 'self' || head.name === 'cls') && !head.call) v = self ? classes([self], 'python_self') : undefined
      else if (head.name === 'super' && head.call) v = self ? classes(supers.get(self)?.types ?? [], 'python_super') : undefined
      else {
        const l = local(scope, head.name)
        if (l) v = l.found ? { classes: l.found, rule: l.rule } : undefined
        else if (l === null) {
          const t = lookup(scope.file, head.name)
          v = !t ? undefined : 'module' in t ? t : head.call && t.syms.every((s) => s.kind === 'function') ? classes(t.syms.flatMap(returned), 'python_return_annotation') : t.syms.every((s) => s.kind === 'class') ? { classes: t.syms, rule: t.rule } : undefined
        }
      }
      for (const { name, call } of rest) {
        if (!v) return undefined
        if ('module' in v) {
          const child = join(v.module, name), found = exported(fileFor(v.module), name)
          v = exists(child) && !found.length ? { module: child } : found.length && found.every((s) => s.kind === 'class') ? { classes: found, rule: 'python_import' } : found.length && call && found.every((s) => s.kind === 'function') ? classes(found.flatMap(returned), 'python_return_annotation') : undefined
        } else {
          const attrs = v.classes.map((c) => attributeOf(c, name)), type = merge(attrs.map((a) => a?.found ?? []))
          const method = !type && call ? merge(v.classes.map((c) => methodsOf(c, name).found.flatMap(returned))) : undefined
          v = type ? { classes: type, rule: attrs[0]!.rule } : method ? { classes: method, rule: 'python_return_annotation' } : undefined
        }
      }
      return v
    } finally { busy.delete(key) }
  }

  // Each base class, named from its own file; one no rule finds makes a lookup through it incomplete.
  for (const r of mine) {
    if (r.type !== 'inherits') continue
    const sub = r.source.symbol ? byLocal.get(r.source.symbol) : undefined
    if (!sub) continue
    const name = text(r.site.path, r.site.range.start_byte, r.site.range.end_byte).replace(/\[[\s\S]*$/, '').trim()
    const found = dottedType(r.site.path, name), entry = supers.get(sub) ?? { types: [], complete: true }
    entry.types.push(...found)
    if (found.length !== 1) entry.complete = false
    supers.set(sub, entry)
    if (found.length) out.set(r, bind(r, found, lookupRule(r.site.path, name)))
  }
  for (const rel of mine) {
    const file = rel.site.path
    const site = rel.source.symbol ? byLocal.get(rel.source.symbol) : undefined
    const scope: Scope = { file, fn: site?.kind === 'module' ? undefined : site, cls: classOf(site) }
    const keep = (list: Sym[]) => list.filter((s) => reaches(file, s))
    if (rel.type === 'references') {
      const name = rel.detail?.name, chain = name ? chainOf(name) : undefined
      const v = chain ? valueOf(scope, chain) : undefined
      const found = v && 'classes' in v ? keep(v.classes.filter((s) => s.kind === 'class' && s !== site)) : []
      if (found.length) out.set(rel, bind(rel, found, lookupRule(file, name!)))
      continue
    }
    const callee = rel.detail?.callee
    if (rel.type !== 'calls' || !callee) continue
    const form = callForm(text(file, rel.site.range.start_byte, rel.site.range.end_byte), callee)
    if (!form) continue
    if (form.form === 'bare') {
      // A function nested in an enclosing function shadows the module's, a parameter or variable of that name is a value no rule types.
      const nested = functionsAround(site).flatMap((fn) => (byQualified.get(`${fn.qualified_name}.${callee}`) ?? []).filter((s) => s.kind === 'function'))
      if (nested.length) { out.set(rel, bind(rel, nested, 'python_nested_function')); continue }
      if (local(scope, callee)) continue
      const t = lookup(file, callee), found = t && 'syms' in t ? keep(t.syms) : []
      if (found.length) out.set(rel, bind(rel, found, t && 'syms' in t ? t.rule : 'python_import'))
      continue
    }
    if (form.form !== 'member') continue
    const chain = chainOf(form.before)
    const v = chain ? valueOf(scope, chain) : undefined
    if (!v) continue
    if ('module' in v) {
      const found = keep(exported(fileFor(v.module), callee))
      if (found.length) out.set(rel, bind(rel, found, 'python_module_attribute'))
      continue
    }
    const r = v.classes.map((c) => methodsOf(c, callee)), found = keep(r.flatMap((x) => x.found))
    if (found.length) out.set(rel, bind(rel, found, v.rule, { ambiguous: r.some((x) => !x.complete) }))
  }
  return out
}
