// HTTP routes of Rails and Laravel (#879, #880), read once per index as workspace facts: a route file names a controller that another file declares, so
// no one file's facts hold the whole link. A route is an `endpoint` symbol (`VERB path`, as the Python and C# rules write it) and an inferred
// `exposes` of the controller method, rule `rails_route` or `laravel_route`. A route the rules cannot read, and a controller method no file declares,
// stay unresolved with the reason: nothing is guessed. The `http_route` link from a client to the handler is made from these facts like any other.
import path from 'node:path'
import type { Node } from 'web-tree-sitter'
import { byteOffsets } from './offsets.js'
import { laravelRoutes } from './laravel-routes.js'
import { railsRoutes } from './rails-routes.js'

export type Handler = { kind: 'method'; cls: string; hint: string; method: string; exact: boolean } | { kind: 'closure'; node: Node; label: string }
/** One route a file declares: the endpoint (when its verb and path are readable), the handler (when named), and why either is missing. */
export type Decl = { site: Node; from?: string; verb?: string; path?: string; handler?: Handler; why?: string }

export type RouteDeps = {
  languageOf: Map<string, string>
  read: (file: string) => string
  parse: (grammar: string, text: string) => Promise<{ root: Node; done: () => void }>
  symbols: (file: string) => Promise<Array<Record<string, unknown>>>
}

const RAILS_FILE = /(?:^|\/)config\/routes\.rb$/
// routes/console.php and routes/channels.php declare no HTTP routes; routes/api.php gets the `api` prefix a Laravel application gives it.
const LARAVEL_FILE = /(?:^|\/)routes\/(?!console\.php$|channels\.php$)(?:[\w.-]+\/)*[\w.-]+\.php$/

export async function webRouteFacts(deps: RouteDeps) {
  const symbols: Array<Record<string, unknown>> = [], relationships: unknown[] = [], diagnostics: unknown[] = []
  const files = [...deps.languageOf].filter(([, l]) => l === 'ruby' || l === 'php').map(([f]) => f).sort()
  const routeFiles = files.filter((f) => RAILS_FILE.test(f) || LARAVEL_FILE.test(f))
  if (!routeFiles.length) return { symbols, relationships, file_results: [], diagnostics }
  const byBase = new Map<string, string[]>()
  for (const f of files) byBase.set(path.posix.basename(f), [...(byBase.get(path.posix.basename(f)) ?? []), f])
  const declared = new Map<string, Promise<Array<Record<string, unknown>>>>()
  const symbolsOf = (f: string) => declared.get(f) ?? declared.set(f, deps.symbols(f)).get(f)!

  /** The method symbols a controller handler names: in the file named by the class, by its qualified name as that language writes it. */
  async function methodsOf(h: Extract<Handler, { kind: 'method' }>, language: string) {
    const found: string[] = []
    for (const f of (byBase.get(path.posix.basename(h.hint)) ?? []).filter((c) => c === h.hint || c.endsWith(`/${h.hint}`))) {
      for (const s of await symbolsOf(f)) {
        if (s.kind !== 'method' && s.kind !== 'function') continue
        // A Ruby qualified name is `<file without extension>:Admin.ReportsController.show`, a PHP one `App.Http.Controllers.OrderController.show`.
        const qn = language === 'ruby' ? String(s.qualified_name).slice(f.replace(/\.[^./]+$/, '').length).replace(/::/g, '.') : String(s.qualified_name), want = `${h.cls}.${h.method}`
        // A Ruby `class Admin::UsersController` names its class by the last part only, so the file's own path (`admin/users_controller.rb`) says the rest.
        if (language === 'ruby' ? qn.startsWith(':') && (qn === `:${want}` || want.endsWith(`.${qn.slice(1)}`)) : h.exact ? qn === want : qn === want || qn.endsWith(`.${want}`)) found.push(String(s.local_id))
      }
    }
    return found
  }

  for (const mine of routeFiles) {
    const file = mine
    try {
      const closers: Array<() => void> = [], text = deps.read(file), language = RAILS_FILE.test(file) ? 'ruby' : 'php', at = byteOffsets(text)
      const { root, done } = await deps.parse(language, text)
      try {
        const range = (n: Node, o = at) => ({ start_byte: o[n.startIndex]!, end_byte: Math.max(o[n.endIndex]!, o[n.startIndex]! + 1), start_line: n.startPosition.row + 1, end_line: n.endPosition.row + 1 })
        // `draw(:name)` reads config/routes/name.rb (FR11360): its own parse stays open until this file's routes are made.
        const dir = file.replace(/routes\.rb$/, 'routes/'), loaded = new Map<string, { root: Node; file: string }>(), texts = new Map<string, Uint32Array>()
        if (language === 'ruby') for (const f of files.filter((g) => g.startsWith(dir) && g.endsWith('.rb'))) {
          const t = deps.read(f), p = await deps.parse('ruby', t)
          closers.push(p.done); loaded.set(f.slice(dir.length, -3), { root: p.root, file: f }); texts.set(f, byteOffsets(t))
        }
        const decls = language === 'ruby' ? railsRoutes(root, (n) => loaded.get(n)) : laravelRoutes(root, /(?:^|\/)routes\/api\.php$/.test(file) ? 'api' : '')
        const rule = language === 'ruby' ? 'rails_route' : 'laravel_route', module = `${file}#module`, seen = new Set<string>()
        const declare = (sym: Record<string, unknown>) => { if (!seen.has(sym.local_id as string)) { seen.add(sym.local_id as string); symbols.push(sym) } }
        for (const d of decls) {
          const file = d.from ?? mine, site = { path: file, range: range(d.site, texts.get(file)) }
          let source = module
          if (d.verb !== undefined && d.path !== undefined) {
            const endpoint = `${d.verb} ${d.path || '/'}`
            source = `${file}#endpoint#${endpoint}`
            declare({ local_id: source, path: file, kind: 'endpoint', name: endpoint, qualified_name: endpoint, range: site.range, signature: null })
          }
          const unresolved = (reason: string, why: string) => relationships.push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: source }, site, resolution: 'unresolved', reason, detail: { rule, why } })
          const h = d.handler
          if (!h) { unresolved('outside_capability', d.why ?? 'the route is not readable'); continue }
          let target: string[]
          if (h.kind === 'closure') {
            const id = `${file}#closure#${h.node.startIndex}`
            declare({ local_id: id, path: file, kind: 'function', name: h.label, qualified_name: `${file}:${h.label}`, range: range(h.node), signature: null })
            target = [id]
          } else target = await methodsOf(h, language)
          if (target.length !== 1) { unresolved(target.length ? 'unknown_name' : 'not_indexed', target.length ? `several declarations of ${(h as { cls: string }).cls}#${(h as { method: string }).method}` : `no declaration of ${(h as { cls: string }).cls}#${(h as { method: string }).method} in the repository`); continue }
          relationships.push({ type: 'exposes', origin: 'framework_adapter', source: { symbol: source }, site, resolution: 'resolved', target: { symbol: target[0] }, detail: { rule, ...(h.kind === 'closure' ? {} : { inferred: 'controller named by convention' }) } })
        }
      } finally { done(); for (const c of closers) c() }
    } catch (e) { diagnostics.push({ level: 'error', message: `could not read the routes of ${file}: ${(e as Error).message}` }) }
  }
  return { symbols, relationships, file_results: [], diagnostics }
}
