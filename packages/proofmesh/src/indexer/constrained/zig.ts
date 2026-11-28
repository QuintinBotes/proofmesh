import path from 'node:path'
import { bind, group, type Model, type Rel, type Sym } from './common.js'

/** Only relative Zig source imports have a file target without evaluating build.zig. */
function modulePath(file: string, name: string): string | undefined {
  if (!name.endsWith('.zig') || path.posix.isAbsolute(name) || name.includes('\\')) return
  const target = path.posix.join(path.posix.dirname(file), name)
  if (!target.startsWith('../')) return target
}

export function resolveZig(model: Model, rels: Rel[]): Map<Rel, Rel> {
  const result = new Map<Rel, Rel>()
  const zig = rels.filter(r => r.site.path.endsWith('.zig'))
  if (!zig.length) return result
  const modules = new Map<string, Sym>(), declarations = new Map<string, Sym[]>()
  for (const s of model.symbols) {
    if (s.producer !== 'syntax' || !s.path.endsWith('.zig')) continue
    if (s.kind === 'module') modules.set(s.path, s)
    else group(declarations, s.qualified_name, s)
  }
  const visibility = new Map<Sym, boolean>()
  function isPublic(s: Sym): boolean {
    if (!visibility.has(s)) visibility.set(s, model.read(s.path)?.subarray(s.start, s.start + 3).toString() === 'pub')
    return visibility.get(s)!
  }
  for (const r of zig) {
    const name = r.type === 'imports' ? r.detail?.module : r.detail?.zig_module
    const target = name === undefined ? r.site.path : modulePath(r.site.path, name)
    const module = target && modules.get(target)
    if (!module) continue
    if (r.type === 'imports') {
      result.set(r, bind(r, [module], 'zig_file_import'))
    } else if (r.type === 'calls' && r.detail?.zig_name) {
      const parts = r.detail.zig_name.split('.')
      let key = module.qualified_name + ':'
      let matches: Sym[] = []
      for (const [i, part] of parts.entries()) {
        key += part
        matches = (declarations.get(key) ?? []).filter(s => i === parts.length - 1
          ? s.kind === 'function' || s.kind === 'method' : ['struct', 'enum', 'type_alias'].includes(s.kind))
        if (target !== r.site.path) matches = matches.filter(isPublic)
        if (!matches.length) break
        key += '.'
      }
      if (matches.length) result.set(r, bind(r, matches, name === undefined ? 'zig_local_declaration' : 'zig_import_member'))
    }
  }
  return result
}
