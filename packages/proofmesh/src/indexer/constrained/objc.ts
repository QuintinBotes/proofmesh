// Objective-C class and protocol names are global: a superclass binds the @interface of that name, an adopted protocol the
// @protocol, wherever the repository declares it. Includes and C functions follow c.ts; a message send binds nothing.
import { bind, group, type Model, type Rel, type Sym } from './common.js'

const OBJC_FILE = /\.(h|m)$/

export function resolveObjc(model: Model, rels: Rel[]): Map<Rel, Rel> {
  const result = new Map<Rel, Rel>()
  // A C++ header's supertypes are not these rules'.
  const heritage = rels.filter(r => (r.type === 'inherits' || r.type === 'implements') && OBJC_FILE.test(r.site.path) && /@(interface|protocol)\b/.test(model.read(r.site.path)?.toString('utf8') ?? ''))
  if (!heritage.length) return result
  const types = new Map<string, Sym[]>(), byLocal = new Map<string, Sym>()
  for (const s of model.symbols) {
    if (!OBJC_FILE.test(s.path)) continue
    byLocal.set(s.local_id, s)
    if (s.kind === 'class' || s.kind === 'interface') group(types, s.name, s)
  }
  for (const r of heritage) {
    // A protocol's own supertypes are protocols too.
    const kind = r.type === 'implements' || byLocal.get(r.source.symbol ?? '')?.kind === 'interface' ? 'interface' : 'class'
    const found = (types.get(r.detail?.name ?? '') ?? []).filter(s => s.kind === kind)
    if (found.length) result.set(r, bind(r, found, 'objc_global_name'))
  }
  return result
}
