// Spring's dependency-injection model for Java (#1093): a class carrying a stereotype annotation is a bean `registered_as` itself and as each interface it
// implements; a `@Bean` method of a configuration class registers its return type; the parameters of the constructor the container calls (the only one, or the
// `@Autowired` one) and `@Autowired` fields are `injects` rows. A type another file declares is named on an unresolved row for the Java rules to bind (resolveJava).
import type { Node } from 'web-tree-sitter'
import { annotations, named, type Routes, type RouteContext } from './http-routes.js'

const STEREOTYPES = new Set(['Component', 'Service', 'Repository', 'Controller', 'RestController', 'Configuration', 'AutoConfiguration', 'ControllerAdvice', 'RestControllerAdvice'])
const CONFIGURATIONS = new Set(['Configuration', 'AutoConfiguration'])
// Types no bean is: a value is not injected by type.
const VALUES = /^(String|Object|Class|Integer|Long|Short|Byte|Boolean|Double|Float|Character|Number|Void|BigDecimal|BigInteger|Duration|Path|File|int|long|short|byte|boolean|double|float|char)$/
// A container type injects its element: `List<Foo>`, `ObjectProvider<Foo>`; a Map injects its values.
const WRAPPERS = /^(List|Set|Collection|Optional|ObjectProvider|ObjectFactory|Provider|Supplier|Map)$/

/** The bean type a declared type names, as written: a wrapper's element, nothing for a value type. */
function beanType(t: Node | null | undefined): string | undefined {
  if (!t) return undefined
  if (t.type === 'generic_type') {
    const base = t.namedChildren[0]!.text, args = named(t.namedChildren.find((x) => x.type === 'type_arguments'))
    return WRAPPERS.test(base.split('.').pop()!) ? beanType(args.at(-1)) : beanType(t.namedChildren[0])
  }
  if (t.type !== 'type_identifier' && t.type !== 'scoped_type_identifier') return undefined
  return VALUES.test(t.text.split('.').pop()!) ? undefined : t.text
}

export function springBeans(root: Node, c: RouteContext, out: Routes): void {
  for (const cls of root.descendantsOfType('class_declaration')) {
    const marks = annotations(cls, 'java'), id = `${c.file}#${cls.startIndex}`
    const stereotype = marks.find((a) => STEREOTYPES.has(a.name))
    if (!stereotype || !c.symbolIds.has(id)) continue
    const site = { path: c.file, range: c.range(stereotype.node) }
    const row = (type: string, source: string, at: typeof site, name: string, form: string) => out.relationships.push({ type, origin: 'syntax', source: { symbol: source }, site: at, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'spring_bean', form, name } })
    out.relationships.push({ type: 'registered_as', origin: 'syntax', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: id }, detail: { rule: 'spring_bean', inferred: 'stereotype_annotation' } })
    for (const t of cls.childForFieldName('interfaces')?.descendantsOfType(['type_identifier', 'scoped_type_identifier']).filter((x) => x.parent?.type === 'type_list') ?? []) row('registered_as', id, site, t.text, 'interface')
    const members = named(cls.namedChildren.find((n) => n.type === 'class_body'))
    const autowired = (n: Node) => annotations(n, 'java').some((a) => a.name === 'Autowired' || a.name === 'Inject')
    const injectParameters = (owner: string, method: Node) => {
      for (const p of named(method.childForFieldName('parameters')).filter((x) => x.type === 'formal_parameter')) { const t = beanType(p.childForFieldName('type')); if (t) row('injects', owner, { path: c.file, range: c.range(p) }, t, 'parameter') }
    }
    const constructors = members.filter((n) => n.type === 'constructor_declaration')
    const called = constructors.length === 1 ? constructors[0] : constructors.find(autowired)
    if (called) injectParameters(id, called)
    for (const f of members.filter((n) => n.type === 'field_declaration' && autowired(n))) { const t = beanType(f.childForFieldName('type')); if (t) row('injects', id, { path: c.file, range: c.range(f) }, t, 'field') }
    if (!marks.some((a) => CONFIGURATIONS.has(a.name))) continue
    for (const m of members.filter((n) => n.type === 'method_declaration')) {
      const bean = annotations(m, 'java').find((a) => a.name === 'Bean'), mid = `${c.file}#${m.startIndex}`
      if (!bean || !c.symbolIds.has(mid)) continue
      const t = beanType(m.childForFieldName('type'))
      if (t) row('registered_as', mid, { path: c.file, range: c.range(bean.node) }, t, 'bean_method')
      injectParameters(mid, m)
    }
  }
}
