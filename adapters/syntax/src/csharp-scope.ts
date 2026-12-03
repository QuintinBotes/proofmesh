// What a C# call site says about its callee beyond the name: the qualifier written before it, and the type of the variable it is called on when the
// source states one (a declared type, `new T()`, a cast, a generic factory's type argument, or the delegate parameter a lambda is given). The core
// binds the name from these facts and the types the repository declares; this file only reads syntax, and never claims a target.
import type { Node, Tree } from 'web-tree-sitter'
import type { CallFacts } from './scope.js'

const TYPE_DECLARATIONS = new Set(['class_declaration', 'struct_declaration', 'record_declaration', 'interface_declaration', 'record_struct_declaration'])
const text = (n: Node | null | undefined) => n?.text.replace(/\s+/g, ' ').trim() ?? ''
const isType = (n: Node | null) => !!n && n.type !== 'implicit_type'
/** The name of a call's callee as written last: `a.F<T>` and `F` are both F. */
const calleeName = (fn: Node | null): string | undefined => {
  if (!fn) return undefined
  if (fn.type === 'identifier') return fn.text
  if (fn.type === 'generic_name') return fn.namedChildren[0]?.text
  if (fn.type === 'member_access_expression') return calleeName(fn.childForFieldName('name'))
  if (fn.type === 'conditional_access_expression') return calleeName(fn.namedChildren.at(-1)?.childForFieldName('name') ?? null)
  return undefined
}

/** What a declaration says about the variable it declares: its type as written, how, or that the type is unknown. */
type Known = { type: string; how: 'declared' | 'new' | 'cast' | 'generic_argument' } | { lambda: Node; index: number } | 'unknown'

/** The type a `var`'s initialiser names: a `new`, a cast, or the one type argument of a generic call (`c.GetInstance<IMediator>()`). */
function initialiserType(e: Node | null): Known {
  while (e?.type === 'parenthesized_expression' && e.namedChildCount === 1) e = e.namedChildren[0]!
  if (!e) return 'unknown'
  if (e.type === 'object_creation_expression') return e.childForFieldName('type') ? { type: text(e.childForFieldName('type')), how: 'new' } : 'unknown'
  if (e.type === 'cast_expression') return { type: text(e.childForFieldName('type')), how: 'cast' }
  if (e.type === 'as_expression') return { type: text(e.childForFieldName('right')), how: 'cast' }
  if (e.type === 'invocation_expression') {
    const fn = e.childForFieldName('function')
    const name = fn?.type === 'member_access_expression' ? fn.childForFieldName('name') : fn
    const args = name?.type === 'generic_name' ? name.namedChildren.find((c) => c.type === 'type_argument_list')?.namedChildren : undefined
    if (args?.length === 1) return { type: text(args[0]), how: 'generic_argument' }
  }
  return 'unknown'
}

/** A `T x` or `var x = e` of a variable_declaration, when it declares the name. */
function ofDeclaration(d: Node, name: string): Known | undefined {
  const declarator = d.namedChildren.find((c) => c.type === 'variable_declarator' && (c.childForFieldName('name') ?? c.namedChildren[0])?.text === name)
  if (!declarator) return undefined
  const type = d.childForFieldName('type') ?? d.namedChildren[0] ?? null
  if (isType(type)) return { type: text(type), how: 'declared' }
  // The initialiser is the last child of the declarator, after its name.
  return initialiserType(declarator.namedChildren.length > 1 ? declarator.namedChildren.at(-1)! : null)
}

const ofParameters = (list: Node | null | undefined, name: string, lambda?: Node): Known | undefined => {
  const params = list?.namedChildren.filter((p) => p.type === 'parameter') ?? []
  for (const [i, p] of params.entries()) {
    const id = p.childForFieldName('name') ?? p.namedChildren.filter((c) => c.type === 'identifier').at(-1)
    if (id?.text !== name) continue
    const type = p.childForFieldName('type') ?? (p.namedChildren.length > 1 ? p.namedChildren[0]! : null)
    if (type && isType(type)) return { type: text(type), how: 'declared' }
    return lambda ? { lambda, index: i } : 'unknown'
  }
  return undefined
}

// A type body's fields and properties by name, the last declaration of a name winning; read once per body and tree, since a body can hold thousands of
// members and is asked about at every call in it (#895).
let bodies: { tree: Tree; byId: Map<number, Map<string, Known>> } | undefined
function membersOf(list: Node): Map<string, Known> {
  if (bodies?.tree !== list.tree) bodies = { tree: list.tree, byId: new Map() }
  let out = bodies.byId.get(list.id)
  if (out) return out
  bodies.byId.set(list.id, out = new Map())
  for (const m of list.namedChildren) {
    if (m.type === 'field_declaration' || m.type === 'event_field_declaration') {
      const d = m.namedChildren.find((c) => c.type === 'variable_declaration')
      for (const c of d?.namedChildren ?? []) {
        const name = c.type === 'variable_declarator' ? (c.childForFieldName('name') ?? c.namedChildren[0])?.text : undefined
        const k = name === undefined ? undefined : ofDeclaration(d!, name)
        if (k) out.set(name!, k)
      }
    } else if (m.type === 'property_declaration') {
      const name = m.childForFieldName('name')?.text
      if (name !== undefined) out.set(name, { type: text(m.childForFieldName('type')), how: 'declared' })
    }
  }
  return out
}

/** What the nearest declaration of a name before a node says: locals, parameters, lambda parameters, loop and catch variables, then the members of the enclosing types. */
function known(name: string, at: Node): Known | undefined {
  for (let child: Node = at, parent = at.parent; parent; child = parent, parent = parent.parent) {
    let found: Known | undefined
    switch (parent.type) {
      case 'block': case 'switch_section': case 'compilation_unit': case 'global_statement':
        for (const s of parent.namedChildren) {
          if (s.startIndex >= child.startIndex) break
          const d = s.type === 'local_declaration_statement' ? s.namedChildren.find((c) => c.type === 'variable_declaration') : undefined
          if (d) found = ofDeclaration(d, name) ?? found
          else if (s.type === 'local_function_statement' && s.childForFieldName('name')?.text === name) found = 'unknown'
        }
        break
      case 'method_declaration': case 'constructor_declaration': case 'local_function_statement': case 'operator_declaration': case 'conversion_operator_declaration': case 'delegate_declaration':
        found = ofParameters(parent.childForFieldName('parameters') ?? parent.namedChildren.find((c) => c.type === 'parameter_list'), name)
        break
      case 'lambda_expression': case 'anonymous_method_expression': {
        const list = parent.childForFieldName('parameters') ?? parent.namedChildren.find((c) => c.type === 'parameter_list' || c.type === 'implicit_parameter')
        if (list?.type === 'implicit_parameter') found = list.text === name ? { lambda: parent, index: 0 } : undefined
        else found = ofParameters(list, name, parent)
        break
      }
      case 'foreach_statement': {
        const id = parent.childForFieldName('left') ?? parent.namedChildren.find((c) => c.type === 'identifier' && c !== parent.childForFieldName('type'))
        if (id?.text === name && child.startIndex > id.endIndex && child.startIndex >= (parent.childForFieldName('right')?.endIndex ?? 0)) { const type = parent.childForFieldName('type'); found = isType(type) ? { type: text(type), how: 'declared' } : 'unknown' }
        break
      }
      case 'for_statement': case 'using_statement': case 'fixed_statement': {
        const d = parent.namedChildren.find((c) => c.type === 'variable_declaration')
        if (d) found = ofDeclaration(d, name)
        break
      }
      case 'catch_clause': {
        const c = parent.namedChildren.find((x) => x.type === 'catch_declaration')
        if (c?.childForFieldName('name')?.text === name) found = { type: text(c.childForFieldName('type')), how: 'declared' }
        break
      }
      case 'declaration_list':
        // A field or property of the enclosing type, anywhere in its body.
        found = membersOf(parent).get(name)
        break
      default:
        // A primary constructor's parameters belong to the whole type.
        if (TYPE_DECLARATIONS.has(parent.type)) found = ofParameters(parent.childForFieldName('parameters') ?? parent.namedChildren.find((c) => c.type === 'parameter_list'), name)
    }
    if (found) return found
  }
  return undefined
}

/** How the call is made: `new T(...)`, a bare name, or on a receiver. The receiver is a variable, a type or namespace path, `this`, `base`, a `new`, or another expression. */
export function csharpFacts(call: Node): CallFacts {
  if (call.type === 'object_creation_expression') {
    const type = call.childForFieldName('type')
    const written = text(type).replace(/<.*$/s, '')
    const qualifier = type?.type === 'qualified_name' ? written.replace(/\.[^.]*$/, '') : ''
    const last = type?.type === 'generic_name' ? type : type?.childForFieldName('name')
    const arity = last?.type === 'generic_name' ? last.namedChildren.find((c) => c.type === 'type_argument_list')?.namedChildren.length : undefined
    return { form: 'new', ...(qualifier ? { qualifier } : {}), ...(arity ? { arity: String(arity) } : {}) }
  }
  if (call.type !== 'invocation_expression') return {}
  const fn = call.childForFieldName('function')
  let operand: Node | null = null
  if (fn?.type === 'member_access_expression') operand = fn.childForFieldName('expression')
  else if (fn?.type === 'conditional_access_expression') operand = fn.childForFieldName('condition') ?? fn.namedChildren[0] ?? null
  else if (fn?.type !== 'identifier' && fn?.type !== 'generic_name') return { receiver: 'expression' }
  if (!operand) return {}
  while (operand.type === 'parenthesized_expression' && operand.namedChildCount === 1) operand = operand.namedChildren[0]!
  if (operand.type === 'this' || operand.type === 'base') return { qualifier: operand.type }
  if (operand.type === 'object_creation_expression') return { receiver_type: text(operand.childForFieldName('type')), receiver_how: 'new' }
  if (operand.type === 'cast_expression') return { receiver_type: text(operand.childForFieldName('type')), receiver_how: 'cast' }
  if (operand.type === 'as_expression') return { receiver_type: text(operand.childForFieldName('right')), receiver_how: 'cast' }
  // `this.x` is the field or property x of the enclosing type.
  let name: Node | null = operand
  if (operand.type === 'member_access_expression' && operand.childForFieldName('expression')?.type === 'this') name = operand.childForFieldName('name')
  if (name?.type === 'identifier') {
    const k = known(name.text, call)
    if (k === 'unknown') return { qualifier: name.text, shadowed: 'local' }
    if (k && 'type' in k) return { qualifier: name.text, shadowed: 'local', receiver_type: k.type, receiver_how: k.how }
    if (k) {
      // A lambda parameter without a type takes the one of the delegate parameter the lambda is passed as.
      const arg = k.lambda.parent, list = arg?.parent, outer = list?.parent
      if (arg?.type === 'argument' && list?.type === 'argument_list' && (outer?.type === 'invocation_expression' || outer?.type === 'object_creation_expression')) {
        const fn2 = outer.type === 'invocation_expression' ? outer.childForFieldName('function') : null
        const callee = outer.type === 'invocation_expression' ? calleeName(fn2) : text(outer.childForFieldName('type')).replace(/<.*$/s, '').split('.').pop()
        if (callee) return { qualifier: name.text, shadowed: 'local', lambda_call: callee, lambda_arg: String(list.namedChildren.findIndex((c) => c.equals(arg))), lambda_param: String(k.index), lambda_member: String(fn2?.type === 'member_access_expression' || fn2?.type === 'conditional_access_expression') }
      }
      return { qualifier: name.text, shadowed: 'local' }
    }
    return { qualifier: name.text, ...(operand !== name ? { shadowed: 'local' } : {}) }
  }
  // A chain of names: a namespace or type path (`A.B.C.F()`), or a member of a value; the core reads it as a path and binds only a type.
  const chain = text(operand)
  return /^[\w.]+(?:<[^()]*>)?$/.test(chain) ? { qualifier: chain.replace(/<[^<>]*>/g, '') } : { receiver: 'expression' }
}
