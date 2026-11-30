// Elixir's rules: a module is a global name, found wherever a `defmodule` declares it, after the file's `alias` directives expand its
// first segment. A remote call `M.f()` binds a public function of M; a bare call one of its own module, else a public function of a
// module the file imports (within `only:` when it lists names). `alias`, `import`, `require` and `use` name the module's file, and
// `@behaviour M` names the module a module implements. A call on a variable or an Erlang module binds nothing.
// shortcut: aliases and imports count for the whole file and arity is ignored; scope them lexically if real repositories need it.
import { bind, callForm, group, type Model, type Rel, type Sym } from './common.js'

export function resolveElixir(model: Model, rels: Rel[]): Map<Rel, Rel> {
  const result = new Map<Rel, Rel>()
  const ex = rels.filter(r => /\.exs?$/.test(r.site.path))
  if (!ex.length) return result
  const local = (s: Sym) => s.qualified_name.slice(s.qualified_name.indexOf(':') + 1)
  const files = new Map<string, Sym>(), byLocal = new Map<string, Sym>(), modules = new Map<string, Sym[]>(), functions = new Map<string, Sym[]>()
  for (const s of model.symbols) {
    if (!/\.exs?$/.test(s.path)) continue
    byLocal.set(s.local_id, s)
    if (s.kind === 'module') files.set(s.path, s)
    else if (s.kind === 'namespace') group(modules, local(s), s)
    else if (s.kind === 'function') group(functions, local(s), s)
  }
  const head = (s: Sym) => model.read(s.path)?.subarray(s.start, s.start + 10).toString('utf8') ?? ''
  const isPublic = (s: Sym) => /^def(macro|delegate|guard)?\s/.test(head(s))
  const text = (r: Rel) => model.read(r.site.path)?.subarray(r.site.range.start_byte, r.site.range.end_byte).toString('utf8') ?? ''
  const aliases = new Map<string, Map<string, string>>(), imports = new Map<string, Array<{ module: string; only?: string[] }>>()
  for (const r of ex) {
    if (r.type !== 'imports' || !r.detail?.module) continue
    const written = text(r), module = r.detail.module
    if (written.startsWith('alias')) aliases.set(r.site.path, (aliases.get(r.site.path) ?? new Map()).set(r.detail.alias ?? module.split('.').at(-1)!, module))
    if (written.startsWith('import')) {
      const only = /only:\s*\[([^\]]*)\]/.exec(written)?.[1]
      imports.set(r.site.path, [...(imports.get(r.site.path) ?? []), { module, ...(only !== undefined ? { only: [...only.matchAll(/(\w+[?!]?):/g)].map(m => m[1]!) } : {}) }])
    }
  }
  const expand = (file: string, name: string) => {
    const [first, ...rest] = name.split('.')
    const full = aliases.get(file)?.get(first!)
    return full ? [full, ...rest].join('.') : name
  }
  for (const r of ex) {
    const file = r.site.path
    if (r.type === 'imports' || r.type === 'implements') {
      const name = r.type === 'imports' ? r.detail?.module : r.detail?.name
      const found = name ? modules.get(r.type === 'imports' && text(r).startsWith('alias') ? name : expand(file, name)) ?? [] : []
      const targets = r.type === 'imports' ? [...new Set(found.map(m => files.get(m.path)!))] : found
      if (targets.length) result.set(r, bind(r, targets, r.type === 'imports' ? 'elixir_module_file' : 'elixir_behaviour'))
      continue
    }
    const callee = r.type === 'calls' ? r.detail?.callee : undefined
    const form = callee ? callForm(text(r), callee) : undefined
    if (!callee || !form) continue
    if (form.form === 'member') {
      if (!/^[A-Z][\w.]*$/.test(form.before)) continue
      const found = (functions.get(`${expand(file, form.before)}.${callee}`) ?? []).filter(isPublic)
      if (found.length) result.set(r, bind(r, found, 'elixir_remote'))
      continue
    }
    const site = r.source.symbol ? byLocal.get(r.source.symbol) : undefined
    if (!site || site.kind === 'module') continue
    const own = site.kind === 'namespace' ? local(site) : local(site).slice(0, -site.name.length - 1)
    const same = functions.get(`${own}.${callee}`) ?? []
    if (same.length) { result.set(r, bind(r, same, 'elixir_same_module')); continue }
    const found = (imports.get(file) ?? []).filter(i => !i.only || i.only.includes(callee)).flatMap(i => (functions.get(`${expand(file, i.module)}.${callee}`) ?? []).filter(isPublic))
    if (found.length) result.set(r, bind(r, found, 'elixir_import'))
  }
  return result
}
