// HTTP routes the syntax tier reads (#877, #878): Spring's mapping annotations on a controller's methods (Java and Kotlin), and Go's net/http, chi, gin and echo
// registrations. Each route is an `endpoint` symbol named `VERB path` (the Python and C# rules' shape: no outer slash, `{name}` for a parameter, `{*name}`
// for a catch-all) that `exposes` its handler, rule `spring_route` or `go_route`, read as inferred: the tier has no types, so a name is taken for
// what it is called. Nothing runs and nothing is followed across files: a path that is not a literal (or a constant of the same file) leaves an unresolved
// `exposes` with its reason, and a Go handler another file declares is named on the row for the Go rules to bind (resolveGo).
import type { Node } from 'web-tree-sitter'
import type { Range } from './common.js'
import { springBeans } from './spring.js'
import { goBinding, goSelectorType } from './go-scope.js'

type Fact = Record<string, unknown>
export type Routes = { symbols: Fact[]; relationships: Fact[]; defs: Array<{ id: string; node: Node; qualified: string }> }
export type RouteContext = { file: string; module: string; range: (n: Node) => Range; symbolIds: Set<string>; enclosing: (n: Node) => string }

export const named = (n: Node | null | undefined) => (n?.namedChildren ?? []).filter((c) => c.type !== 'comment')
const plus = (n: Node) => n.children.some((c) => !c.isNamed && c.type === '+')

/** A string literal (Java, Kotlin or Go) as written between its quotes, without interpolation; a Java text block is none. */
function literalOf(n: Node): string | undefined {
  if (!/^(string_literal|interpreted_string_literal|raw_string_literal)$/.test(n.type) || n.text.startsWith('"""') || n.namedChildren.some((c) => /interpolation/.test(c.type))) return undefined
  // The Kotlin grammar reads `"$name"` as three pieces of content, not as an interpolation.
  if (n.namedChildren.some((c) => c.type === 'string_content') && /(^|[^\\])\$[A-Za-z_{]/.test(n.text)) return undefined
  return n.text.slice(1, -1)
}
/** A string literal, a name that is a constant of the file, or a `+` of those. */
function stringOf(n: Node | null | undefined, consts: Map<string, string>): string | undefined {
  if (!n) return undefined
  if (n.type === 'parenthesized_expression') return stringOf(n.namedChildren[0], consts)
  if (n.type === 'binary_expression' && plus(n)) { const [l, r] = [stringOf(n.namedChildren[0], consts), stringOf(n.namedChildren.at(-1), consts)]; return l === undefined || r === undefined ? undefined : l + r }
  return literalOf(n) ?? consts.get(n.text.replace(/\s/g, ''))
}

/** The names a file's string constants go by: `NAME`, and `Owner.NAME` for one a class holds (Java `static final`, Kotlin `val`, Go `const`). */
function constants(root: Node, lang: string): Map<string, string> {
  const out = new Map<string, string>()
  const add = (name: string, value: Node | null | undefined, at: Node) => {
    const v = stringOf(value, out)
    if (v === undefined) return
    out.set(name, v)
    for (let p = at.parent; p; p = p.parent) if (p.type === 'class_declaration' || p.type === 'object_declaration') { const owner = p.childForFieldName('name')?.text ?? p.namedChildren.find((c) => c.type === 'identifier')?.text; if (owner) out.set(`${owner}.${name}`, v); break }
  }
  if (lang === 'go') {
    for (const spec of root.descendantsOfType('const_spec')) { const values = named(spec.childForFieldName('value')); spec.childrenForFieldName('name').forEach((id, i) => add(id.text, values[i], spec)) }
  } else if (lang === 'java') {
    for (const f of root.descendantsOfType('field_declaration')) if (/\bfinal\b/.test(f.namedChildren.find((c) => c.type === 'modifiers')?.text ?? '')) for (const d of f.namedChildren.filter((c) => c.type === 'variable_declarator')) add(d.childForFieldName('name')!.text, d.childForFieldName('value'), f)
  } else {
    for (const p of root.descendantsOfType('property_declaration')) if (p.children.some((c) => !c.isNamed && c.type === 'val')) add(p.namedChildren.find((c) => c.type === 'variable_declaration')?.namedChildren[0]?.text ?? '', p.namedChildren.at(-1), p)
  }
  return out
}

/** A route's path as the link rule reads it: `{id:\d+}` and `<id>` are `{id}`, `{id...}` and `*id` are `{*id}`, a trailing `**` or `*` is `{*}`, outer and doubled slashes are gone. */
export function endpointOf(verb: string, path: string, star: '{*}' | '{}' = '{*}'): string {
  let flat = '', depth = 0, token = ''
  for (const ch of path) {
    if (ch === '{' && depth++ === 0) { token = ''; continue }
    if (ch === '}' && depth > 0 && --depth === 0) {
      flat += token === '$' ? '' : token.startsWith('*') ? `{${token.replace(/:.*$/s, '')}}` : token.endsWith('...') ? `{*${token.slice(0, -3)}}` : `{${token.replace(/:.*$/s, '')}}`
      continue
    }
    if (depth > 0) token += ch
    else flat += ch
  }
  const segments = flat.split('/').filter(Boolean).map((s) => (s === '**' ? '{*}' : s === '*' ? star : /^:\w+$/.test(s) ? `{${s.slice(1)}}` : /^\*\w+$/.test(s) ? `{*${s.slice(1)}}` : s))
  return `${verb} ${segments.join('/') || '/'}`
}
const joined = (a: string, b: string) => `${a}/${b}`

// ---- Spring ----

export type Annotation = { name: string; node: Node; args: Array<{ key?: string; value: Node }> }
/** The annotations a declaration's modifiers carry, with their arguments by key (none for a lone value). */
export function annotations(decl: Node, lang: string): Annotation[] {
  const mods = decl.namedChildren.find((c) => c.type === 'modifiers')
  return (mods?.namedChildren ?? []).flatMap((a): Annotation[] => {
    if (lang === 'java') {
      if (a.type !== 'annotation' && a.type !== 'marker_annotation') return []
      return [{ name: a.childForFieldName('name')!.text.split('.').pop()!, node: a, args: named(a.childForFieldName('arguments')).map((v) => (v.type === 'element_value_pair' ? { key: v.childForFieldName('key')!.text, value: v.childForFieldName('value')! } : { value: v })) }]
    }
    if (a.type !== 'annotation') return []
    const call = a.namedChildren.find((c) => c.type === 'constructor_invocation'), type = (call ?? a).namedChildren.find((c) => c.type === 'user_type')
    if (!type) return []
    const args = named(call?.namedChildren.find((c) => c.type === 'value_arguments')).flatMap((v) => (v.children.some((c) => c.type === '=') ? [{ key: v.namedChildren[0]!.text, value: v.namedChildren.at(-1)! }] : v.namedChildren.length ? [{ value: v.namedChildren[0]! }] : []))
    return [{ name: type.text.split('.').pop()!, node: a, args }]
  })
}
/** The elements of an annotation value written as one or an array: `"/a"`, `{"/a"}`, `["/a"]`, `arrayOf("/a")`. */
function elements(v: Node): Node[] {
  if (v.type === 'element_value_array_initializer' || v.type === 'collection_literal') return named(v)
  if (v.type === 'call_expression' && /^(arrayOf|listOf|setOf)$/.test(v.namedChildren[0]?.text ?? '')) return named(v.namedChildren.find((c) => c.type === 'value_arguments')).map((a) => a.namedChildren[0]!)
  return [v]
}
const VERB_ANNOTATIONS: Record<string, string> = { GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT', DeleteMapping: 'DELETE', PatchMapping: 'PATCH' }
const paths = (a: Annotation | undefined, consts: Map<string, string>): string[] | null => {
  const v = a?.args.find((x) => x.key === 'value' || x.key === 'path' || x.key === undefined)?.value
  if (!v) return ['']
  const all = elements(v).map((e) => stringOf(e, consts))
  return all.every((s) => s !== undefined) ? (all as string[]) : null
}

function springRoutes(root: Node, lang: string, c: RouteContext, out: Routes): void {
  const consts = constants(root, lang), declared = new Set<string>()
  const inferred = 'mapping_annotation'
  for (const cls of root.descendantsOfType('class_declaration')) {
    const classMapping = annotations(cls, lang)
    if (!classMapping.some((a) => a.name === 'RestController' || a.name === 'Controller')) continue
    const prefixes = paths(classMapping.find((a) => a.name === 'RequestMapping'), consts)
    const body = cls.namedChildren.find((n) => n.type === 'class_body')
    const methods = named(body).filter((n) => n.type === (lang === 'java' ? 'method_declaration' : 'function_declaration'))
    const isHandler = (m: Node) => annotations(m, lang).some((a) => a.name in VERB_ANNOTATIONS || a.name === 'RequestMapping')
    // A `@ModelAttribute` method of the controller runs before each of its handlers (#993): each handler calls it, so a change to it reaches every endpoint of the controller.
    const modelAttributes = methods.filter((m) => !isHandler(m) && annotations(m, lang).some((a) => a.name === 'ModelAttribute') && c.symbolIds.has(`${c.file}#${m.startIndex}`))
    for (const m of methods) {
      const mapping = annotations(m, lang).find((a) => a.name in VERB_ANNOTATIONS || a.name === 'RequestMapping')
      const handler = `${c.file}#${m.startIndex}`
      if (!mapping || !c.symbolIds.has(handler)) continue
      const site = { path: c.file, range: c.range(mapping.node) }
      for (const a of modelAttributes) out.relationships.push({ type: 'calls', origin: 'syntax', source: { symbol: handler }, site, resolution: 'resolved', target: { symbol: `${c.file}#${a.startIndex}` }, detail: { rule: 'spring_model_attribute', inferred: 'model_attribute_annotation' } })
      const methodPaths = paths(mapping, consts)
      let verbs: string[] | null = mapping.name === 'RequestMapping' ? ['ANY'] : [VERB_ANNOTATIONS[mapping.name]!]
      const listed = mapping.args.find((a) => a.key === 'method')?.value
      if (listed && mapping.name === 'RequestMapping') { const v = elements(listed).map((e) => e.text.split('.').pop()!.toUpperCase()); verbs = v.length && v.every((x) => /^[A-Z]+$/.test(x)) ? v : null }
      const why = !prefixes ? 'the class mapping is not a string literal or a constant of the file' : !methodPaths ? 'the mapping path is not a string literal or a constant of the file' : !verbs ? 'the request methods are not names' : undefined
      if (why) { out.relationships.push({ type: 'exposes', origin: 'syntax', source: { symbol: handler }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'spring_route', why } }); continue }
      for (const verb of verbs!) for (const p of prefixes!) for (const q of methodPaths!) {
        const name = endpointOf(verb, joined(p, q), '{}'), id = `${c.file}#endpoint#${name}`
        if (!declared.has(id)) { declared.add(id); out.symbols.push({ local_id: id, path: c.file, kind: 'endpoint', name, qualified_name: name, range: site.range, signature: null }) }
        out.relationships.push({ type: 'exposes', origin: 'syntax', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: handler }, detail: { rule: 'spring_route', inferred } })
      }
    }
  }
}

/**
 * JPA entities (#993): a class annotated `@Entity` and `@Table(name = "vets")` maps to the table `vets` (the schema argument is not read). A class with `@Entity` and no
 * literal table name takes its table from the persistence provider's naming strategy (Hibernate's default and Spring Boot's differ), which is not read: the `maps_to`
 * stays unresolved with that reason and no table is guessed.
 */
function jpaEntities(root: Node, lang: string, c: RouteContext, out: Routes): void {
  const consts = constants(root, lang), declared = new Set<string>()
  for (const cls of root.descendantsOfType('class_declaration')) {
    const marks = annotations(cls, lang), entity = marks.find((a) => a.name === 'Entity'), table = marks.find((a) => a.name === 'Table'), id = `${c.file}#${cls.startIndex}`
    if (!entity || !c.symbolIds.has(id)) continue
    const site = { path: c.file, range: c.range((table ?? entity).node) }
    const written = table?.args.find((x) => x.key === 'name')?.value, name = written ? stringOf(written, consts) : undefined
    if (!name) { out.relationships.push({ type: 'maps_to', origin: 'syntax', source: { symbol: id }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'jpa_table', why: written ? 'the @Table name is not a string literal or a constant of the file' : 'the entity has no @Table name: its table comes from the naming strategy, which is not read' } }); continue }
    const tableId = `${c.file}#table#${name}`
    if (!declared.has(tableId)) { declared.add(tableId); out.symbols.push({ local_id: tableId, path: c.file, kind: 'table', name, qualified_name: name, range: site.range, signature: null }) }
    out.relationships.push({ type: 'maps_to', origin: 'syntax', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: tableId }, detail: { rule: 'jpa_table' } })
  }
}

// ---- Go ----

const VERBS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE'])
const ROUTER_TYPE = /\b(chi\.(Router|Mux)|gin\.(Engine|RouterGroup|IRouter|IRoutes)|echo\.(Echo|Group)|http\.ServeMux|(routing\.)?RouteRegister)\b/
const CONSTRUCTORS = /^(Default|New|NewRouter|NewMux|NewServeMux)$/
type Router = { prefix: string | null; inferred?: string; why?: string }
const PARAMETER = 'the router is a parameter: where it is mounted is not read'
const UNKNOWN = 'the receiver is not known to be a router: the call is read by its name and a path that starts with a slash'

/** The names a Go declaration binds: `x := e`, `var x = e` (any scope up to the file). */
function goInit(name: string, at: Node): { rhs: Node | undefined; at: Node } | { param: Node } | undefined {
  for (let child = at, p = at.parent; p; child = p, p = p.parent) {
    if (p.type === 'statement_list' || p.type === 'source_file') {
      for (const s of p.namedChildren.filter((x) => x.startIndex < child.startIndex || p.type === 'source_file').reverse()) {
        const specs = s.type === 'short_var_declaration' ? [s] : s.type === 'var_declaration' ? s.descendantsOfType('var_spec') : []
        for (const spec of specs) {
          const ids = spec.type === 'var_spec' ? spec.childrenForFieldName('name') : named(spec.childForFieldName('left')), i = ids.findIndex((id) => id.text === name)
          if (i >= 0) return { rhs: named(spec.childForFieldName(spec.type === 'var_spec' ? 'value' : 'right'))[i], at: spec }
        }
      }
    }
    if (p.type === 'func_literal' || p.type === 'function_declaration' || p.type === 'method_declaration') {
      const param = named(p.childForFieldName('parameters')).find((d) => d.childrenForFieldName('name').some((id) => id.text === name))
      if (param) return { param }
    }
  }
  return undefined
}

function goRoutes(root: Node, c: RouteContext, out: Routes): void {
  const imports = root.descendantsOfType('import_spec').map((s) => literalOf(s.childForFieldName('path')!) ?? '')
  const has = (prefix: string) => imports.some((p) => p === prefix || p.startsWith(`${prefix}/`))
  const http = has('net/http'), kit = has('github.com/go-chi/chi') || has('github.com/gin-gonic/gin') || has('github.com/labstack/echo') || /\bRouteRegister\b/.test(root.text)
  if (!http && !kit) return
  const consts = constants(root, 'go'), declared = new Set<string>(), used = new Set<string>()
  const callOf = (n: Node | null | undefined) => (n?.type === 'call_expression' && n.childForFieldName('function')?.type === 'selector_expression' ? { fn: n.childForFieldName('function')!, field: n.childForFieldName('function')!.childForFieldName('field')!.text, args: named(n.childForFieldName('arguments')) } : undefined)

  /** The router an expression is: the prefix its routes are under, or undefined when it is not one the rules know. */
  function routerOf(e: Node | null | undefined, at: Node, seen = 0): Router | undefined {
    if (!e || seen > 16) return undefined
    if (e.type === 'parenthesized_expression' || (e.type === 'unary_expression' && e.childForFieldName('operator')?.type === '&')) return routerOf(e.namedChildren.at(-1), at, seen + 1)
    const call = callOf(e)
    if (call) {
      const operand = call.fn.childForFieldName('operand')
      if (CONSTRUCTORS.test(call.field) && operand?.type === 'identifier' && /^(gin|echo|chi|http)$/.test(operand.text)) return { prefix: '' }
      if (call.field === 'With' || call.field === 'Use') return routerOf(operand, e, seen + 1)
      if (call.field === 'Group' || call.field === 'Route') {
        const outer = routerOf(operand, e, seen + 1), arg = call.args[0]
        if (!outer) return undefined
        if (!arg || arg.type === 'func_literal') return outer
        const p = stringOf(arg, consts)
        return p === undefined ? { ...outer, prefix: null, why: 'a group prefix is not a string literal or a constant of the file' } : { ...outer, prefix: outer.prefix === null ? null : joined(outer.prefix, p) }
      }
      return undefined
    }
    if (e.type !== 'identifier') return undefined
    if (e.text === 'http') return { prefix: '' }
    const found = goInit(e.text, at)
    if (!found) return undefined
    if ('rhs' in found) return routerOf(found.rhs, found.at, seen + 1)
    // chi's `r.Route("/x", func(r chi.Router) {...})` and `r.Group(func(r chi.Router) {...})`: the closure's router is the call's, under its prefix.
    const lit = found.param.parent?.parent, owner = lit?.type === 'func_literal' ? callOf(lit.parent?.parent) : undefined
    if (owner && (owner.field === 'Route' || owner.field === 'Group') && owner.args.at(-1)?.id === lit!.id) return routerOf(lit!.parent!.parent!, lit!.parent!.parent!, seen + 1)
    return ROUTER_TYPE.test(found.param.childForFieldName('type')?.text ?? '') ? { prefix: '', inferred: PARAMETER } : undefined
  }

  for (const call of root.descendantsOfType('call_expression')) {
    const parts = callOf(call)
    if (!parts) continue
    const { field, args } = parts
    // chi-style `m.Combo(path).Get(h).Post(mw, h2)`: each verb of the chain is a route on the Combo's path and router, its last argument the handler (#1012).
    let combo: ReturnType<typeof callOf>
    for (let o = parts.fn.childForFieldName('operand'), p = callOf(o); p && !combo; o = p.fn.childForFieldName('operand'), p = callOf(o)) if (p.field === 'Combo' && p.args.length === 1) combo = p
    const upper = field.toUpperCase(), isVerb = (field === upper || field === field[0]!.toUpperCase() + field.slice(1).toLowerCase()) && VERBS.has(upper)
    // The verb and the pattern argument: gin's `Handle("GET", p, h)`, chi's `Method("GET", p, h)` and echo's `Add("GET", p, h)` name the verb first.
    const verbFirst = args.length >= 3 && ((field === 'Handle' && kit) || ((field === 'Method' || field === 'MethodFunc' || field === 'Add') && kit))
    const shape = combo ? (isVerb && args.length >= 1 ? { verb: upper, at: 0 } : undefined) : isVerb && kit && args.length >= 2 ? { verb: upper, at: 0 } : field === 'Any' && kit && args.length >= 2 ? { verb: 'ANY', at: 0 } : verbFirst ? { verb: undefined, at: 1 } : (field === 'Handle' || field === 'HandleFunc') && (http || kit) && args.length >= 2 ? { verb: 'ANY', at: 0 } : undefined
    // Gorilla's `r.HandleFunc(p, h).Methods("GET")` names its verb after the call, which is not read.
    if (!shape || (call.parent?.type === 'selector_expression' && call.parent.childForFieldName('operand')?.id === call.id && /^(Methods|Headers|Queries|Schemes|Host)$/.test(call.parent.childForFieldName('field')?.text ?? ''))) continue
    const site = { path: c.file, range: c.range(call) }
    const router = routerOf((combo ?? parts).fn.childForFieldName('operand'), call), pathArg = combo ? combo.args[0] : args[shape.at]
    let pattern = stringOf(pathArg, consts), verb = shape.verb
    if (verbFirst) { const v = stringOf(args[0], consts)?.toUpperCase(); verb = v !== undefined && VERBS.has(v) ? v : undefined; if (verb === undefined && pattern !== undefined) continue }
    else if ((field === 'Handle' || field === 'HandleFunc') && pattern !== undefined) {
      // A Go 1.22 pattern is `[METHOD ][HOST]/[PATH]`.
      const m = /^(?:([A-Z]+)\s+)?(.*)$/s.exec(pattern.trim())!
      if (m[1]) verb = VERBS.has(m[1]) ? m[1] : undefined
      pattern = m[2]!.startsWith('/') || !m[2]!.includes('/') ? m[2]! : m[2]!.slice(m[2]!.indexOf('/'))
    }
    // Only a call on a router the rules know may have a path that is no literal; any other receiver must show a route.
    if (!router && !combo && !(pattern !== undefined && pattern.startsWith('/'))) continue
    if (!router && !combo && /^(Get|Post|Put|Delete|Patch|Head|Options|Connect|Trace)$/.test(field) && !(args.at(-1)?.type === 'func_literal' || /^(identifier|selector_expression)$/.test(args.at(-1)!.type))) continue
    let base: Router = router ?? { prefix: '', inferred: UNKNOWN }
    // `m.Group("/user", func() { m.Post(...) })`: a closure with no parameter registers on the router it captured, under the group's prefix (FR9921).
    const receiver = (combo ?? parts).fn.childForFieldName('operand')?.text, groups: Node[] = []
    for (let n: Node | null = call.parent; n; n = n.parent) {
      const owner = n.type === 'func_literal' && !named(n.childForFieldName('parameters')).length ? callOf(n.parent?.parent) : undefined
      if (owner && (owner.field === 'Group' || owner.field === 'Route') && owner.args.slice(1).some((a) => a.id === n.id) && owner.fn.childForFieldName('operand')?.text === receiver) groups.unshift(owner.args[0]!)
    }
    for (const g of groups) {
      const p = stringOf(g, consts)
      base = base.prefix === null ? base : p === undefined ? { ...base, prefix: null, why: 'a group prefix is not a string literal or a constant of the file' } : { ...base, prefix: joined(base.prefix, p) }
    }
    const why = pattern === undefined ? 'the route pattern is not a string literal or a constant of the file' : base.prefix === null ? base.why : verb === undefined ? 'the request method is not a name the rules read' : undefined
    if (why) { out.relationships.push({ type: 'exposes', origin: 'syntax', source: { symbol: c.enclosing(call) }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'go_route', why } }); continue }
    const name = endpointOf(verb!, joined(base.prefix!, pattern!)), id = `${c.file}#endpoint#${name}`
    if (!declared.has(id)) { declared.add(id); out.symbols.push({ local_id: id, path: c.file, kind: 'endpoint', name, qualified_name: name, range: site.range, signature: null }) }
    const detail = { rule: 'go_route', inferred: 'route_call', ...(base.inferred ? { router: base.inferred } : {}) }
    let handler = args.at(-1)!
    const wrapped = callOf(handler)
    // Grafana's `routing.Wrap(h)` and net/http's `http.HandlerFunc(h)` return their one argument as the handler.
    if (wrapped && (wrapped.fn.text === 'http.HandlerFunc' || /^(\w+\.)?Wrap$/.test(wrapped.fn.text)) && wrapped.args.length === 1) handler = wrapped.args[0]!
    if (handler.type === 'func_literal') {
      // An inline handler becomes a function symbol named after its registration, as Express's does.
      const label = combo ? `${combo.fn.text}(${pathArg!.text}).${field}` : `${parts.fn.text}(${args[verbFirst ? 1 : 0]!.text})`, qualified = `${c.module}:${label}`
      let local = `${c.file}#function#${qualified}`
      for (let n = 2; used.has(local); n++) local = `${c.file}#function#${qualified}~${n}`
      used.add(local)
      out.symbols.push({ local_id: local, path: c.file, kind: 'function', name: label, qualified_name: qualified, range: c.range(handler), signature: null })
      out.defs.push({ id: local, node: handler, qualified: label })
      out.relationships.push({ type: 'exposes', origin: 'syntax', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: local }, detail })
      continue
    }
    // A named handler is bound by the Go rules from what the row says about it, as for a call: the name, its qualifier and the type a receiver is declared as.
    const target = handler.type === 'identifier' ? handler : handler.type === 'selector_expression' ? handler.childForFieldName('field')! : undefined
    const chain = (n: Node | null): string | null => (!n ? null : n.type === 'identifier' ? n.text : n.type === 'selector_expression' && n.childForFieldName('field') ? ((o) => (o ? `${o}.${n.childForFieldName('field')!.text}` : null))(chain(n.childForFieldName('operand'))) : null)
    const qualifier = handler.type === 'selector_expression' ? chain(handler.childForFieldName('operand')) : undefined
    if (!target || qualifier === null) { out.relationships.push({ type: 'exposes', origin: 'syntax', source: { symbol: id }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { ...detail, why: 'the handler is not a function or a method the rules can name' } }); continue }
    const first = (qualifier ?? target.text).split('.')[0]!, binding = goBinding(first, handler)
    out.relationships.push({ type: 'exposes', origin: 'syntax', source: { symbol: id }, site, resolution: 'unresolved', reason: 'outside_capability', detail: { ...detail, callee: target.text, ...(qualifier ? { qualifier } : {}), ...(binding ? { shadowed: 'local', ...(qualifier === first ? goSelectorType(binding, first) : {}) } : {}) } })
  }
}

export function routeFacts(lang: string, root: Node, text: string, c: RouteContext): Routes {
  const out: Routes = { symbols: [], relationships: [], defs: [] }
  if ((lang === 'java' || lang === 'kotlin') && text.includes('org.springframework')) springRoutes(root, lang, c, out)
  if ((lang === 'java' || lang === 'kotlin') && /\b(jakarta|javax)\.persistence\b/.test(text)) jpaEntities(root, lang, c, out)
  if ((lang === 'java' || lang === 'kotlin') && text.includes('org.springframework')) springBeans(root, c, out, lang)
  if (lang === 'go') goRoutes(root, c, out)
  return out
}
