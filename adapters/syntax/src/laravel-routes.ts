// Laravel routes (#880): the `Route::get(...)`, `Route::resource(...)` and `Route::prefix(...)->group(...)` calls of routes/*.php, read as `VERB path` ->
// controller method declarations. Nothing runs: a path or handler that is not a literal keeps a reason, a route not written on the `Route` facade
// (`$router->get`) is not read, and a class is found by its name and, when the file names it in full or in a `use`, by its namespace.
import type { Node } from 'web-tree-sitter'
import { singular } from './rails.js'
import type { Decl } from './web-routes.js'

type Cls = { name: string; full: boolean }
type Ctx = { prefix: string; controller?: Cls; namespace: string }
type Call = { name: string; args: Node[]; node: Node }
const join = (...p: Array<string | undefined>) => p.filter(Boolean).join('/')
const normal = (p: string) => p.replace(/\{(\*?\w+)\??(?::[^}]*)?\}/g, '{$1}').replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
const dotted = (s: string) => s.replace(/^\\+/, '').replace(/\\+/g, '.')

/** A string literal without interpolation. */
function str(n: Node | undefined): string | undefined {
  if (!n || (n.type !== 'string' && n.type !== 'encapsed_string') || n.namedChildren.some((c) => c.type !== 'string_content' && c.type !== 'escape_sequence')) return undefined
  return n.namedChildren.filter((c) => c.type === 'string_content').map((c) => c.text).join('')
}
/** The elements of an array literal, each as [key, value]. */
const elements = (n: Node | undefined) => (n?.type === 'array_creation_expression' ? n.namedChildren.filter((e) => e.type === 'array_element_initializer').map((e) => (e.namedChildren.length > 1 ? [e.namedChildren[0]!, e.namedChildren[1]!] as const : [undefined, e.namedChildren[0]!] as const)) : undefined)
/** The strings of `'a'`, `['a', 'b']` and `'a', 'b'` arguments; undefined when one is not a literal. */
function strings(args: Node[]): string[] | undefined {
  const all = args.flatMap((a) => elements(a)?.map(([, v]) => v) ?? [a]).map(str)
  return all.every((s) => s !== undefined) ? (all as string[]) : undefined
}

export function laravelRoutes(root: Node, defaultPrefix: string): Decl[] {
  const out: Decl[] = []
  const unread = (site: Node, why: string): void => { out.push({ site, why }) }
  // `use App\Http\Controllers\OrderController;` and `use ... as C`: the name a file calls a class, to the class in full.
  const uses = new Map<string, string>()
  for (const u of root.descendantsOfType('namespace_use_clause')) {
    const q = u.namedChildren.find((c) => c.type === 'qualified_name' || c.type === 'name'), alias = u.childForFieldName('alias')
    if (q) uses.set(alias?.text ?? q.text.split('\\').at(-1)!, dotted(q.text))
  }
  const named = (s: string): Cls | undefined => (!/^\\?[\w\\]+$/.test(s) ? undefined : s.includes('\\') ? { name: dotted(s), full: true } : { name: s, full: false })
  const classOf = (n: Node | undefined): Cls | undefined => {
    if (n?.type !== 'class_constant_access_expression' || n.namedChildren.at(-1)?.text !== 'class') { const s = str(n); return s === undefined ? undefined : named(s) }
    const c = n.namedChildren[0]!
    return c.type === 'qualified_name' ? { name: dotted(c.text), full: true } : uses.has(c.text) ? { name: uses.get(c.text)!, full: true } : { name: c.text, full: false }
  }
  const handler = (h: Node | undefined, ctx: Ctx, verb: string, written: string) => {
    if (h?.type === 'anonymous_function' || h?.type === 'arrow_function') return { kind: 'closure' as const, node: h, label: `Route::${verb.toLowerCase()}('${written}')` }
    const method = (cls: Cls | undefined, m: string) => (cls ? { kind: 'method' as const, cls: cls.name, hint: `${cls.name.split('.').at(-1)}.php`, method: m, exact: cls.full } : undefined)
    const pair = elements(h)
    if (pair?.length === 2) { const m = str(pair[1]![1]); return m !== undefined ? method(classOf(pair[0]![1]), m) : undefined }
    const s = str(h), at = s?.indexOf('@') ?? -1
    // `'OrderController@show'` is a class of the group's `namespace` under Laravel's default `App\Http\Controllers`.
    const underNamespace = (k: Cls | undefined) => (k && !k.full ? { name: ['App.Http.Controllers', ctx.namespace.replace(/\//g, '.'), k.name].filter(Boolean).join('.'), full: true } : k)
    if (s !== undefined && at > 0) return method(underNamespace(named(s.slice(0, at))), s.slice(at + 1))
    // A bare string is a method of the group's controller, or else an invokable class.
    if (s !== undefined) return ctx.controller ? method(ctx.controller, s) : method(underNamespace(named(s)), '__invoke')
    const invokable = classOf(h)
    return invokable ? method(invokable, '__invoke') : undefined
  }
  function emit(site: Node, verbs: string[], written: string | undefined, h: Node | undefined, ctx: Ctx) {
    if (written === undefined) return unread(site, 'the route path is not a literal')
    const found = handler(h, ctx, verbs[0]!, written), path = normal(join(ctx.prefix, written))
    for (const verb of verbs) out.push({ site, verb, path, ...(found ? { handler: found } : { why: 'the route handler is not a closure, [Controller::class, method] or Controller@method literal' }) })
  }
  /** `Route::resource('photos', PhotoController::class)`: the seven actions, or the five of an API resource. */
  function resource(call: Call, rest: Call[], ctx: Ctx, api: boolean, written?: string, controller?: Node) {
    const name = written ?? str(call.args[0]), cls = classOf(controller ?? call.args[1])
    if (name === undefined || !cls) return unread(call.node, 'a resource name or controller is not a literal')
    const only = rest.find((c) => c.name === 'only'), except = rest.find((c) => c.name === 'except')
    const a = only ? strings(only.args) : undefined, b = except ? strings(except.args) : undefined
    if ((only && !a) || (except && !b)) return unread(call.node, 'only or except is not a literal')
    // `photos.comments` is nested under the `{photo}` of its parent.
    const parts = name.split('.'), last = parts.at(-1)!, param = singular(last).replace(/-/g, '_')
    const base = join(ctx.prefix, ...parts.slice(0, -1).flatMap((s) => [s, `{${singular(s).replace(/-/g, '_')}}`]), last), member = `${base}/{${param}}`
    const table: Array<[string, string[], string]> = [['index', ['GET'], base], ['create', ['GET'], `${base}/create`], ['store', ['POST'], base], ['show', ['GET'], member], ['edit', ['GET'], `${member}/edit`], ['update', ['PUT', 'PATCH'], member], ['destroy', ['DELETE'], member]]
    for (const [action, verbs, p] of table) {
      if ((api && (action === 'create' || action === 'edit')) || (a && !a.includes(action)) || b?.includes(action)) continue
      for (const verb of verbs) out.push({ site: call.node, verb, path: normal(p), handler: { kind: 'method', cls: cls.name, hint: `${cls.name.split('.').at(-1)}.php`, method: action, exact: cls.full } })
    }
  }

  /** `Route::a()->b()->c()` from its first call to its last, or undefined when the chain does not start at the `Route` facade. */
  function chain(n: Node): Call[] | undefined {
    const args = (a: Node | null) => (a?.namedChildren ?? []).filter((x) => x.type === 'argument').map((x) => x.namedChildren.at(-1)!).filter(Boolean)
    if (n.type === 'scoped_call_expression') return n.childForFieldName('scope')?.text === 'Route' ? [{ name: n.childForFieldName('name')!.text, args: args(n.childForFieldName('arguments')), node: n }] : undefined
    if (n.type !== 'member_call_expression') return undefined
    const before = chain(n.childForFieldName('object')!)
    return before && [...before, { name: n.childForFieldName('name')!.text, args: args(n.childForFieldName('arguments')), node: n }]
  }
  const walkBody = (cb: Node | undefined, ctx: Ctx) => { const b = cb?.childForFieldName('body'); if (b) statement(b, ctx) }

  function statement(n: Node, ctx: Ctx): void {
    const call = n.type === 'expression_statement' ? n.namedChildren[0] : n
    const calls = call && chain(call)
    if (!calls) { if (n.type !== 'expression_statement') for (const c of n.namedChildren) statement(c, ctx); return }
    let c = ctx
    for (const [i, { name, args, node }] of calls.entries()) {
      const rest = calls.slice(i + 1)
      switch (name) {
        case 'prefix': { const p = str(args[0]); if (p === undefined) return unread(node, 'a group prefix is not a literal'); c = { ...c, prefix: join(c.prefix, p) }; break }
        case 'controller': { const k = classOf(args[0]); if (!k) return unread(node, 'a group controller is not a class literal'); c = { ...c, controller: k }; break }
        case 'namespace': { const s = str(args[0]); if (s === undefined) return unread(node, 'a group namespace is not a literal'); c = { ...c, namespace: join(c.namespace, s) }; break }
        case 'group': {
          // `Route::group(['prefix' => 'v1', 'namespace' => 'Admin'], function () {...})` carries its attributes in the first argument.
          const attrs = new Map((elements(args[0]) ?? []).flatMap(([k, v]) => (k && str(k) ? [[str(k)!, v] as const] : [])))
          const p = attrs.has('prefix') ? str(attrs.get('prefix')) : '', ns = attrs.has('namespace') ? str(attrs.get('namespace')) : ''
          if (p === undefined || ns === undefined) return unread(node, 'a group prefix or namespace is not a literal')
          return walkBody(args.at(-1), { ...c, prefix: join(c.prefix, p), namespace: join(c.namespace, ns) })
        }
        case 'get': case 'post': case 'put': case 'patch': case 'delete': case 'options': return emit(node, [name.toUpperCase()], str(args[0]), args[1] ?? undefined, c)
        case 'any': return emit(node, ['ANY'], str(args[0]), args[1], c)
        case 'match': { const v = strings([args[0]!]); return v ? emit(node, v.map((x) => x.toUpperCase()), str(args[1]), args[2], c) : unread(node, 'the verbs of match are not literals') }
        case 'resource': case 'apiResource': return resource(calls[i]!, rest, c, name === 'apiResource')
        case 'resources': case 'apiResources':
          for (const [k, v] of elements(args[0]) ?? []) if (k) resource(calls[i]!, rest, c, name === 'apiResources', str(k), v)
          return
        default: break
      }
    }
  }

  statement(root, { prefix: defaultPrefix, namespace: '' })
  return out
}
