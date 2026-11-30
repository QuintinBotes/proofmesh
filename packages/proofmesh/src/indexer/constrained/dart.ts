// Dart's rules: an import names a file by a relative URI, or `package:<name>/<path>` in the `lib` directory beside the pubspec.yaml
// that names the package. A bare name binds the top-level declaration of its own file, else of the files it imports with no prefix or
// combinator. Inside a class, a member of that name binds first, and a class that extends or mixes in another binds nothing else.
// A call on a receiver binds nothing: its type is not known here.
// shortcut: a local variable or parameter of the same name does not hide a top-level one; read local scopes if that misbinds in practice.
import path from 'node:path'
import { bind, group, type Model, type Rel, type Sym } from './common.js'

export function resolveDart(model: Model, rels: Rel[]): Map<Rel, Rel> {
  const result = new Map<Rel, Rel>()
  const dart = rels.filter(r => r.site.path.endsWith('.dart'))
  if (!dart.length) return result
  const modules = new Map<string, Sym>(), byLocal = new Map<string, Sym>(), byName = new Map<string, Sym[]>()
  const local = (s: Sym) => s.qualified_name.slice(s.qualified_name.indexOf(':') + 1)
  for (const s of model.symbols) {
    if (!s.path.endsWith('.dart')) continue
    byLocal.set(s.local_id, s)
    if (s.kind === 'module') modules.set(s.path, s)
    else group(byName, `${s.path}\0${local(s)}`, s)
  }
  // pubspec.yaml is not captured, so a package is found where its name is the directory's, or where the importing file's own package is.
  const target = (file: string, uri: string): Sym | undefined => {
    const pkg = /^package:(\w+)\/(.+)$/.exec(uri)
    if (pkg) return [...modules.values()].find(m => {
      if (m.path !== `lib/${pkg[2]}` && !m.path.endsWith(`/lib/${pkg[2]}`)) return false
      const root = m.path.slice(0, -`lib/${pkg[2]}`.length)
      return path.posix.basename(root) === pkg[1] || file.startsWith(root)
    })
    if (/^\w+:/.test(uri)) return undefined
    return modules.get(path.posix.join(path.posix.dirname(file), uri))
  }
  const text = (r: Rel) => model.read(r.site.path)?.subarray(r.site.range.start_byte, r.site.range.end_byte).toString('utf8') ?? ''
  const visible = new Map<string, string[]>()
  for (const r of dart) {
    if (r.type !== 'imports' || !r.detail?.module) continue
    const module = target(r.site.path, r.detail.module)
    if (!module) continue
    result.set(r, bind(r, [module], 'dart_import'))
    if (!r.detail.alias && !/\b(show|hide)\b/.test(text(r))) visible.set(r.site.path, [...(visible.get(r.site.path) ?? []), module.path])
  }
  const extending = new Set(dart.filter(r => r.type === 'inherits').map(r => r.source.symbol))
  const topLevel = (file: string, name: string) => {
    const own = byName.get(`${file}\0${name}`)
    return own?.length ? own : (visible.get(file) ?? []).flatMap(f => byName.get(`${f}\0${name}`) ?? [])
  }
  for (const r of dart) {
    const name = r.type === 'calls' ? r.detail?.callee : r.type === 'inherits' || r.type === 'implements' ? r.detail?.name : undefined
    if (!name) continue
    const file = r.site.path
    if (r.type === 'calls') {
      const before = model.read(file)?.subarray(Math.max(0, r.site.range.start_byte - 64), r.site.range.start_byte).toString('utf8').trimEnd() ?? ''
      if (before.endsWith('.')) continue
      const site = r.source.symbol ? byLocal.get(r.source.symbol) : undefined
      const cls = site?.kind === 'method' ? local(site).slice(0, local(site).lastIndexOf('.')) : undefined
      const owner = cls ? byName.get(`${file}\0${cls}`)?.[0] : undefined
      const member = cls ? byName.get(`${file}\0${cls}.${name}`) : undefined
      if (member?.length) { result.set(r, bind(r, member, 'dart_same_class')); continue }
      if (owner && extending.has(owner.local_id)) continue
    }
    const found = topLevel(file, name).filter(s => r.type === 'calls' ? s.kind === 'function' || s.kind === 'class' : s.kind === 'class')
    if (found.length) result.set(r, bind(r, found, 'dart_top_level'))
  }
  return result
}
