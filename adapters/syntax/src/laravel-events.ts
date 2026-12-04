// Laravel event listeners (#993): `protected $listen = [Event::class => [Listener::class, ...]]` of a service provider, read as the listener's `handle`
// method (else `__invoke`) `handles` the event class, the edge direction MediatR's handlers have (handler -> request). Nothing runs: a map that is not
// a literal array, and an event or listener the repository does not declare, stay unresolved with the reason. `Event::listen(...)` calls, closures and
// event discovery by `handle(Event $e)` type hints are not read.
import path from 'node:path'
import type { Node } from 'web-tree-sitter'
import { byteOffsets } from './offsets.js'
import type { RouteDeps } from './web-routes.js'

const dotted = (s: string) => s.replace(/^\\+/, '').replace(/\\+/g, '.')

export async function laravelListeners(deps: RouteDeps) {
  const symbols: Array<Record<string, unknown>> = [], relationships: unknown[] = [], diagnostics: unknown[] = []
  const files = [...deps.languageOf].filter(([, l]) => l === 'php').map(([f]) => f).sort()
  const providers = files.filter((f) => /ServiceProvider\.php$/.test(f) && /\$listen\b/.test(safeRead(deps, f)))
  if (!providers.length) return { symbols, relationships, file_results: [], diagnostics }
  const byBase = new Map<string, string[]>()
  for (const f of files) byBase.set(path.posix.basename(f), [...(byBase.get(path.posix.basename(f)) ?? []), f])
  const declared = new Map<string, Promise<Array<Record<string, unknown>>>>()
  const symbolsOf = (f: string) => declared.get(f) ?? declared.set(f, deps.symbols(f)).get(f)!
  /** The symbols of a class written as `Name` or in full, by the file of that name; `want` is its dotted path under the namespace. */
  async function find(cls: { name: string; full: boolean }, member?: string): Promise<string[]> {
    const hint = `${cls.name.split('.').at(-1)}.php`, found: string[] = []
    for (const f of byBase.get(hint) ?? []) {
      for (const s of await symbolsOf(f)) {
        const qn = String(s.qualified_name), want = member ? `${cls.name}.${member}` : cls.name
        if ((member ? s.kind === 'method' || s.kind === 'function' : s.kind === 'class' || s.kind === 'interface') && (cls.full ? qn === want : qn === want || qn.endsWith(`.${want}`))) found.push(String(s.local_id))
      }
    }
    return found
  }

  for (const file of providers) {
    try {
      const text = deps.read(file), at = byteOffsets(text), { root, done } = await deps.parse('php', text)
      try {
        const range = (n: Node) => ({ start_byte: at[n.startIndex]!, end_byte: Math.max(at[n.endIndex]!, at[n.startIndex]! + 1), start_line: n.startPosition.row + 1, end_line: n.endPosition.row + 1 })
        const uses = new Map<string, string>()
        for (const u of root.descendantsOfType('namespace_use_clause')) {
          const q = u.namedChildren.find((c) => c.type === 'qualified_name' || c.type === 'name'), alias = u.childForFieldName('alias')
          if (q) uses.set(alias?.text ?? q.text.split('\\').at(-1)!, dotted(q.text))
        }
        const classOf = (n: Node | undefined): { name: string; full: boolean; method?: string } | undefined => {
          if (n?.type === 'string' || n?.type === 'encapsed_string') {
            const s = n.namedChildren.filter((c) => c.type === 'string_content').map((c) => c.text).join(''), [c, m] = s.split('@')
            return c && /^\\?[\w\\]+$/.test(c) ? { name: dotted(c), full: c.includes('\\'), ...(m ? { method: m } : {}) } : undefined
          }
          if (n?.type !== 'class_constant_access_expression' || n.namedChildren.at(-1)?.text !== 'class') return undefined
          const c = n.namedChildren[0]!
          return c.type === 'qualified_name' ? { name: dotted(c.text), full: true } : uses.has(c.text) ? { name: uses.get(c.text)!, full: true } : { name: c.text, full: false }
        }
        const module = `${file}#module`
        for (const prop of root.descendantsOfType('property_element')) {
          if (prop.namedChildren[0]?.text !== '$listen') continue
          const map = prop.namedChildren.find((c) => c.type === 'array_creation_expression')
          for (const entry of map?.namedChildren.filter((e) => e.type === 'array_element_initializer') ?? []) {
            const [key, value] = entry.namedChildren
            const event = classOf(key), site = { path: file, range: range(entry) }
            const unresolved = (reason: string, why: string) => relationships.push({ type: 'handles', origin: 'framework_adapter', source: { symbol: module }, site, resolution: 'unresolved', reason, detail: { rule: 'laravel_listener', why } })
            if (!event || value?.type !== 'array_creation_expression' || entry.namedChildren.length < 2) { unresolved('outside_capability', 'an $listen entry is not Event::class => [Listener::class, ...]'); continue }
            const events = await find(event)
            if (events.length !== 1) { unresolved(events.length ? 'unknown_name' : 'not_indexed', events.length ? `several declarations of ${event.name}` : `no declaration of ${event.name} in the repository`); continue }
            for (const l of value.namedChildren.filter((e) => e.type === 'array_element_initializer')) {
              const listener = classOf(l.namedChildren.at(-1)), lsite = { path: file, range: range(l) }
              if (!listener) { relationships.push({ type: 'handles', origin: 'framework_adapter', source: { symbol: module }, site: lsite, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'laravel_listener', why: 'a listener is not a Class::class or a Class@method literal' } }); continue }
              const methods = await find(listener, listener.method ?? 'handle'), found = methods.length || listener.method ? methods : await find(listener, '__invoke')
              if (found.length !== 1) { relationships.push({ type: 'handles', origin: 'framework_adapter', source: { symbol: module }, site: lsite, resolution: 'unresolved', reason: found.length ? 'unknown_name' : 'not_indexed', detail: { rule: 'laravel_listener', why: found.length ? `several declarations of ${listener.name}#handle` : `no handle method of ${listener.name} in the repository` } }); continue }
              relationships.push({ type: 'handles', origin: 'framework_adapter', source: { symbol: found[0] }, site: lsite, resolution: 'resolved', target: { symbol: events[0] }, detail: { rule: 'laravel_listener', ...(event.full && listener.full ? {} : { inferred: 'class named without its namespace' }) } })
            }
          }
        }
      } finally { done() }
    } catch (e) { diagnostics.push({ level: 'error', message: `could not read the listeners of ${file}: ${(e as Error).message}` }) }
  }
  return { symbols, relationships, file_results: [], diagnostics }
}

function safeRead(deps: RouteDeps, f: string): string { try { return deps.read(f) } catch { return '' } }
