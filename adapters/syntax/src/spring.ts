// Spring's dependency-injection model for Java (#1093): a class carrying a stereotype annotation is a bean `registered_as` itself and as each interface it
// implements; a `@Bean` method of a configuration class registers its return type; the parameters of the constructor the container calls (the only one, or the
// `@Autowired` one) and `@Autowired` fields are `injects` rows. A type another file declares is named on an unresolved row for the Java rules to bind (resolveJava).
import type { Node } from 'web-tree-sitter'
import { annotations, named, type Routes, type RouteContext } from './http-routes.js'

const STEREOTYPES = new Set(['Component', 'Service', 'Repository', 'Controller', 'RestController', 'Configuration', 'AutoConfiguration', 'ControllerAdvice', 'RestControllerAdvice'])
const CONFIGURATIONS = new Set(['Configuration', 'AutoConfiguration'])
// Types no bean is: a value is not injected by type.
const VALUES = /^(Int|Any|Unit|Nothing|String|Object|Class|Integer|Long|Short|Byte|Boolean|Double|Float|Character|Number|Void|BigDecimal|BigInteger|Duration|Path|File|int|long|short|byte|boolean|double|float|char)$/
// A container type injects its element: `List<Foo>`, `ObjectProvider<Foo>`; a Map injects its values.
const WRAPPERS = /^(List|Set|Collection|Optional|ObjectProvider|ObjectFactory|Provider|Supplier|Map)$/

/** The identifier-type parts of a Kotlin `user_type` (`a.b.Foo`) and its type arguments. */
const kotlinType = (t: Node) => ({ base: t.namedChildren.filter((x) => x.type === 'identifier').map((x) => x.text).join('.'), args: named(t.namedChildren.find((x) => x.type === 'type_arguments')).map((x) => x.namedChildren.find((y) => y.type === 'user_type')) })

/** The bean type a declared type names, as written: a wrapper's element, nothing for a value type. Java and Kotlin spell a type with different nodes. */
function beanType(t: Node | null | undefined): string | undefined {
  if (!t) return undefined
  if (t.type === 'nullable_type') return beanType(t.namedChildren.find((x) => x.type === 'user_type'))
  if (t.type === 'user_type') {
    const { base, args } = kotlinType(t)
    if (!WRAPPERS.test(base.split('.').pop()!)) return VALUES.test(base.split('.').pop()!) ? undefined : base
    return beanType(args.at(-1))
  }
  if (t.type === 'generic_type') {
    const base = t.namedChildren[0]!.text, args = named(t.namedChildren.find((x) => x.type === 'type_arguments'))
    return WRAPPERS.test(base.split('.').pop()!) ? beanType(args.at(-1)) : beanType(t.namedChildren[0])
  }
  if (t.type !== 'type_identifier' && t.type !== 'scoped_type_identifier') return undefined
  return VALUES.test(t.text.split('.').pop()!) ? undefined : t.text
}
/** A Kotlin member's declared type: the type node that is a direct child (a function's return type, a variable's type), not one inside the body. */
const kotlinTypeOf = (n: Node) => n.namedChildren.find((x) => x.type === 'user_type' || x.type === 'nullable_type')

/** The `@Conditional*` annotations of a declaration, as written, for the label on the rows that register by it (#1093). */
const conditions = (marks: ReturnType<typeof annotations>) => marks.filter((a) => a.name.startsWith('Conditional')).map((a) => a.node.text.replace(/^@/, '').replace(/\s+/g, ' ').slice(0, 160))

export function springBeans(root: Node, c: RouteContext, out: Routes, lang: 'java' | 'kotlin' = 'java'): void {
  const kotlin = lang === 'kotlin'
  for (const cls of root.descendantsOfType('class_declaration')) {
    const marks = annotations(cls, lang), id = `${c.file}#${cls.startIndex}`
    const stereotype = marks.find((a) => STEREOTYPES.has(a.name))
    if (!stereotype || !c.symbolIds.has(id)) continue
    const site = { path: c.file, range: c.range(stereotype.node) }
    const classConditions = conditions(marks)
    const row = (type: string, source: string, at: typeof site, name: string, form: string, when: string[] = []) => out.relationships.push({ type, origin: 'syntax', source: { symbol: source }, site: at, resolution: 'unresolved', reason: 'outside_capability', detail: { rule: 'spring_bean', form, name, ...(when.length ? { condition: when.join('; ') } : {}) } })
    out.relationships.push({ type: 'registered_as', origin: 'syntax', source: { symbol: id }, site, resolution: 'resolved', target: { symbol: id }, detail: { rule: 'spring_bean', inferred: 'stereotype_annotation', ...(classConditions.length ? { condition: classConditions.join('; ') } : {}) } })
    const supertypes = kotlin
      ? named(cls.namedChildren.find((n) => n.type === 'delegation_specifiers')).flatMap((d) => d.namedChildren.filter((x) => x.type === 'user_type'))
      : cls.childForFieldName('interfaces')?.descendantsOfType(['type_identifier', 'scoped_type_identifier']).filter((x) => x.parent?.type === 'type_list') ?? []
    for (const t of supertypes) row('registered_as', id, site, kotlin ? kotlinType(t).base : t.text, 'interface', classConditions)
    const members = named(cls.namedChildren.find((n) => n.type === 'class_body'))
    const autowired = (n: Node) => annotations(n, lang).some((a) => a.name === 'Autowired' || a.name === 'Inject')
    const injectParameters = (owner: string, params: Node[]) => {
      for (const p of params) { const t = beanType(kotlin ? kotlinTypeOf(p) : p.childForFieldName('type')); if (t) row('injects', owner, { path: c.file, range: c.range(p) }, t, 'parameter') }
    }
    const paramsOf = (method: Node) => kotlin ? named(method.namedChildren.find((x) => x.type === 'function_value_parameters')).filter((x) => x.type === 'parameter') : named(method.childForFieldName('parameters')).filter((x) => x.type === 'formal_parameter')
    // Kotlin: the primary constructor (its parameters are `class_parameter`) and the secondary ones are the class's constructors.
    const primary = kotlin ? cls.namedChildren.find((n) => n.type === 'primary_constructor') : undefined
    const constructors = [...(primary ? [primary] : []), ...members.filter((n) => n.type === (kotlin ? 'secondary_constructor' : 'constructor_declaration'))]
    const called = constructors.length === 1 ? constructors[0] : constructors.find(autowired)
    if (called) injectParameters(id, called === primary ? named(primary!.namedChildren.find((x) => x.type === 'class_parameters')).filter((x) => x.type === 'class_parameter') : paramsOf(called))
    for (const f of members.filter((n) => n.type === (kotlin ? 'property_declaration' : 'field_declaration') && autowired(n))) { const t = beanType(kotlin ? kotlinTypeOf(f.namedChildren.find((x) => x.type === 'variable_declaration') ?? f) : f.childForFieldName('type')); if (t) row('injects', id, { path: c.file, range: c.range(f) }, t, 'field') }
    if (!marks.some((a) => CONFIGURATIONS.has(a.name))) continue
    for (const m of members.filter((n) => n.type === (kotlin ? 'function_declaration' : 'method_declaration'))) {
      const methodMarks = annotations(m, lang), bean = methodMarks.find((a) => a.name === 'Bean'), mid = `${c.file}#${m.startIndex}`
      if (!bean || !c.symbolIds.has(mid)) continue
      const t = beanType(kotlin ? kotlinTypeOf(m) : m.childForFieldName('type'))
      if (t) row('registered_as', mid, { path: c.file, range: c.range(bean.node) }, t, 'bean_method', [...classConditions, ...conditions(methodMarks)])
      injectParameters(mid, paramsOf(m))
    }
  }
}
