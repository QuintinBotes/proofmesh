// Rails routes (#879): the `get`, `resources`, `namespace`, `scope`, `member` and `collection` calls of a `draw` block in config/routes.rb, read as
// `VERB path` -> `controller#action` declarations. Nothing runs: a name, path, `to:`, `only:` or `except:` that is not a literal makes its route
// unreadable (it keeps a reason), `draw(:name)` inlines config/routes/name.rb in the scope of the call (FR11360), and the inflector is the common cases only (rails.ts).
import type { Node } from 'web-tree-sitter'
import { argsOf, name, names, plural, singular } from './rails.js'
import type { Decl } from './web-routes.js'

type Ctx = { path: string; module: string; controller?: string; resource?: { collection: string; member: string } }
const join = (...p: Array<string | undefined>) => p.filter(Boolean).join('/')
/** `:id` is `{id}`, `*rest` is `{*rest}`, an optional `(...)` group and the format suffix are dropped, slashes are single. */
const normal = (p: string) => p.replace(/\([^()]*\)/g, '').replace(/:(\w+)/g, '{$1}').replace(/\*(\w+)/g, '{*$1}').replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
/** `admin/reports` is `Admin.ReportsController`, in the file `admin/reports_controller.rb`. */
const controllerClass = (c: string) => ({ cls: `${c.split('/').filter(Boolean).map((s) => s.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')).join('.')}Controller`, hint: `${c.replace(/^\/+/, '')}_controller.rb` })

const ACTIONS = ['index', 'create', 'new', 'show', 'edit', 'update', 'destroy']
/** The option `key` as a list of names: undefined when absent, null when it is not a literal. */
const listOf = (o: Map<string, Node>, key: string): string[] | undefined | null => {
  const n = o.get(key)
  // `%i[index show]` and `%w[index show]`.
  if (n?.type === 'symbol_array' || n?.type === 'string_array') return n.namedChildren.map((c) => c.text)
  return n ? names(n) ?? null : undefined
}

export function railsRoutes(root: Node, drawn: (name: string) => { root: Node; file: string } | undefined = () => undefined): Decl[] {
  const out: Decl[] = [], drawing: string[] = []
  let cur: string | undefined
  const concerns = new Map<string, Node>()
  const unread = (site: Node, why: string): void => { out.push({ site, why, from: cur }) }
  const route = (site: Node, verbs: string[], path: string, ctrl: string | undefined, action: string | undefined) => {
    for (const verb of verbs) out.push({ site, from: cur, verb, path: normal(path), ...(ctrl && action ? { handler: { kind: 'method' as const, ...controllerClass(ctrl), method: action, exact: true } } : { why: 'the route names no controller and action' }) })
  }
  const block = (call: Node, ctx: Ctx) => { const b = call.childForFieldName('block')?.childForFieldName('body'); if (b) for (const s of b.namedChildren) statement(s, ctx) }

  function resources(call: Node, ctx: Ctx, single: boolean) {
    const a = argsOf(call), only = listOf(a.options, 'only'), except = listOf(a.options, 'except')
    const written = a.positional.map(name)
    if (only === null || except === null || !written.length || written.some((w) => w === undefined)) return unread(call, 'a resource name, only or except is not a literal')
    for (const n of written as string[]) {
      const segment = name(a.options.get('path')) ?? n, ctrl = name(a.options.get('controller')) ?? (single ? plural(n) : n)
      const base = join(ctx.path, segment), param = name(a.options.get('param')) ?? 'id'
      const member = single ? base : join(base, `:${param}`), nested = single ? base : join(base, `:${singular(n)}_${param}`)
      const ctrlPath = join(ctx.module, ctrl)
      const table: Array<[string, string[], string]> = single
        ? [['create', ['POST'], base], ['new', ['GET'], join(base, 'new')], ['show', ['GET'], base], ['edit', ['GET'], join(base, 'edit')], ['update', ['PATCH', 'PUT'], base], ['destroy', ['DELETE'], base]]
        : [['index', ['GET'], base], ['create', ['POST'], base], ['new', ['GET'], join(base, 'new')], ['show', ['GET'], member], ['edit', ['GET'], join(member, 'edit')], ['update', ['PATCH', 'PUT'], member], ['destroy', ['DELETE'], member]]
      for (const [action, verbs, p] of table) if ((only ?? ACTIONS).includes(action) && !(except ?? []).includes(action)) route(call, verbs, p, ctrlPath, action)
      block(call, { path: nested, module: ctx.module, controller: ctrl, resource: { collection: base, member } })
    }
  }

  function verbRoute(call: Node, method: string, ctx: Ctx) {
    const a = argsOf(call), all = call.childForFieldName('arguments')?.namedChildren ?? []
    // `get "reports" => "reports#show"` writes the path as the key of a hash pair.
    const rocket = all.find((p) => p.type === 'pair' && p.childForFieldName('key')?.type === 'string')
    const written = method === 'root' ? '' : name(a.positional[0]) ?? name(rocket?.childForFieldName('key') ?? undefined)
    const via = method === 'match' ? (a.options.get('via')?.type === 'simple_symbol' && a.options.get('via')!.text === ':all' ? ['ANY'] : listOf(a.options, 'via')?.map((v) => v.toUpperCase())) : [method === 'root' ? 'GET' : method.toUpperCase()]
    if (written === undefined || !via?.length) return unread(call, written === undefined ? 'the route path is not a literal' : 'match names no verb in via:')
    const target = a.options.get('to') ?? rocket?.childForFieldName('value') ?? (method === 'root' ? a.positional[0] : undefined)
    const on = name(a.options.get('on')), path = join(on === 'member' || on === 'collection' ? ctx.resource?.[on] ?? ctx.path : ctx.path, written)
    const ctrlOpt = name(a.options.get('controller')), actionOpt = name(a.options.get('action'))
    if (target) {
      const t = name(target), at = t?.indexOf('#') ?? -1
      if (t === undefined || at < 1) return unread(call, 'the route has no literal controller#action target (a redirect, a Rack app or a computed name)')
      return route(call, via, path, join(ctx.module, t.slice(0, at)), t.slice(at + 1))
    }
    const segments = written.split('/').filter((s) => s && !/^[:*(]/.test(s))
    // `get :ship` in a resource is its action, and `get "photos/search"` names photos#search.
    if (ctrlOpt || ctx.controller) return route(call, via, path, join(ctx.module, ctrlOpt ?? ctx.controller), actionOpt ?? segments.at(-1))
    return route(call, via, path, segments.length > 1 ? join(ctx.module, segments.slice(0, -1).join('/')) : undefined, actionOpt ?? segments.at(-1))
  }

  function statement(n: Node, ctx: Ctx): void {
    if (n.type !== 'call') { for (const c of n.namedChildren) statement(c, ctx); return }
    if (n.childForFieldName('receiver')) return
    const method = n.childForFieldName('method')?.text ?? '', a = argsOf(n)
    switch (method) {
      case 'resources': return resources(n, ctx, false)
      case 'resource': return resources(n, ctx, true)
      case 'get': case 'post': case 'put': case 'patch': case 'delete': case 'match': case 'root': return verbRoute(n, method, ctx)
      case 'namespace': {
        const seg = name(a.positional[0])
        if (seg === undefined) return unread(n, 'a namespace name is not a literal')
        return block(n, { path: join(ctx.path, name(a.options.get('path')) ?? seg), module: join(ctx.module, name(a.options.get('module')) ?? seg) })
      }
      case 'scope': {
        const seg = a.positional.length ? name(a.positional[0]) : '', own = name(a.options.get('path'))
        if (seg === undefined || (a.options.has('path') && own === undefined) || (a.options.has('module') && !name(a.options.get('module')))) return unread(n, 'a scope path or module is not a literal')
        return block(n, { path: join(ctx.path, seg, own), module: join(ctx.module, name(a.options.get('module'))), controller: name(a.options.get('controller')) ?? ctx.controller })
      }
      case 'controller': { const c = name(a.positional[0]); return c === undefined ? unread(n, 'a controller name is not a literal') : block(n, { ...ctx, controller: c }) }
      case 'member': case 'collection': return ctx.resource ? block(n, { ...ctx, path: ctx.resource[method] }) : undefined
      case 'constraints': case 'defaults': case 'shallow': return block(n, ctx)
      case 'concern': { const c = name(a.positional[0]); if (c) concerns.set(c, n); return }
      case 'concerns': {
        for (const c of a.positional.map(name)) { const b = c ? concerns.get(c) : undefined; if (b) block(b, ctx); else unread(n, 'a concern is not declared in this file') }
        return
      }
      case 'draw': {
        const d = name(a.positional[0]), f = d === undefined ? undefined : drawn(d)
        if (d === undefined || !f) return unread(n, d === undefined ? 'draw names a routes file that is not a literal' : `draw(${d}) cannot read config/routes/${d}.rb`)
        if (drawing.includes(f.file)) return unread(n, `draw(${d}) loads ${f.file} again while it is being drawn`)
        const prior = cur
        drawing.push(f.file); cur = f.file
        for (const s of f.root.namedChildren) statement(s, ctx)
        drawing.pop(); cur = prior
        return
      }
    }
  }

  // `Rails.application.routes.draw do ... end`, and an engine's `Foo::Engine.routes.draw`.
  for (const c of root.descendantsOfType('call')) {
    const recv = c.childForFieldName('receiver')
    if (c.childForFieldName('method')?.text === 'draw' && recv && /\broutes$/.test(recv.text)) block(c, { path: '', module: '' })
  }
  return out
}
