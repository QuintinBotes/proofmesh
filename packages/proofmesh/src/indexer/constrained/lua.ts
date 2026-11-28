// Match only conventional repository-root Lua modules and the names their literal return table exports.
import { bind, group, type Model, type Rel, type Sym } from './common.js'

export function resolveLua(model: Model, rels: Rel[]): Map<Rel, Rel> {
  const result = new Map<Rel, Rel>()
  const lua = rels.filter(r => r.site.path.endsWith('.lua'))
  if (!lua.length) return result
  const byId = new Map<string, Sym>(), modules = new Map<string, Sym>()
  const members = new Map<string, Sym[]>()
  for (const s of model.symbols) {
    if (s.producer !== 'syntax' || !s.path.endsWith('.lua')) continue
    byId.set(s.local_id, s)
    if (s.kind === 'method' || s.kind === 'function') {
      const dot = s.qualified_name.lastIndexOf('.')
      if (dot > 0) group(members, `${s.path}\0${s.qualified_name.slice(0, dot)}`, s)
    }
    if (s.kind === 'module') modules.set(s.path, s)
  }
  const exports = new Map<string, Sym[]>()
  for (const r of lua) {
    if (r.type !== 'references' || !r.detail) continue
    for (const id of r.candidates ?? []) {
      const symbol = byId.get(id)
      if (!symbol || symbol.path !== r.site.path) continue
      if (r.detail.lua_export) group(exports, `${symbol.path}\0${r.detail.lua_export}`, symbol)
      if (r.detail.lua_export_table && symbol.kind === 'namespace') {
        for (const member of members.get(`${symbol.path}\0${symbol.qualified_name}`) ?? []) group(exports, `${symbol.path}\0${member.name}`, member)
      }
    }
  }
  for (const r of lua) {
    const name = r.type === 'imports' ? r.detail?.module : r.type === 'calls' ? r.detail?.lua_module : undefined
    if (!name) continue
    const stem = name.replaceAll('.', '/')
    const files = [modules.get(`${stem}.lua`), modules.get(`${stem}/init.lua`)].filter((s): s is Sym => !!s)
    if (!files.length) continue
    if (r.type === 'imports') result.set(r, bind(r, files, 'lua_require'))
    else {
      const functions = files.flatMap(f => exports.get(`${f.path}\0${r.detail?.callee}`) ?? [])
      if (functions.length) result.set(r, bind(r, functions, 'lua_module_field', { ambiguous: files.length > 1 }))
    }
  }
  return result
}
