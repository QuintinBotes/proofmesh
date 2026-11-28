import type { Node } from 'web-tree-sitter'

const children = (n: Node | null) => n?.namedChildren.filter(c => c.type !== 'comment') ?? []
const hasName = (n: Node, name: string) => n.childrenForFieldName('name').some(id => id.text === name)
const leftNames = (n: Node) => children(n.childForFieldName('left'))

function declaration(n: Node, name: string, at: number): Node | undefined {
  if (n.type === 'short_var_declaration') {
    if (n.endIndex <= at && leftNames(n).some(id => id.text === name)) return n
  } else if (['var_declaration', 'const_declaration', 'type_declaration', 'var_spec_list'].includes(n.type)) {
    for (const spec of n.namedChildren) {
      if (spec.type === 'var_spec_list') {
        const found = declaration(spec, name, at)
        if (found) return found
      } else if (spec.endIndex <= at && hasName(spec, name)) return spec
    }
  }
}

function functionBinding(fn: Node, name: string): Node | undefined {
  for (const field of ['parameters', 'result', 'type_parameters', 'receiver']) {
    const parameter = children(fn.childForFieldName(field)).find(p => hasName(p, name))
    if (parameter) return parameter
  }
  // A generic receiver declares its own type parameters in the method.
  const receiver = fn.childForFieldName('receiver')
  return receiver?.descendantsOfType('type_arguments').find(args => args.descendantsOfType('type_identifier').some(t => t.text === name))
}

function caseBinding(n: Node, name: string): Node | undefined {
  if (n.type === 'communication_case') {
    const receive = n.childForFieldName('communication')
    if (receive?.children.some(c => c.type === ':=') && leftNames(receive).some(id => id.text === name)) return receive
  }
  if (n.type === 'type_case' || n.type === 'default_case') {
    const alias = n.parent?.childForFieldName('alias')
    if (alias?.text === name) return alias
  }
}

/** Return the declaration that owns the identifier, including bindings with an unknown type. */
export function goBinding(name: string, at: Node): Node | undefined {
  for (let child = at, parent = child.parent; parent; child = parent, parent = parent.parent) {
    if (parent.type === 'statement_list') {
      const block = parent.parent
      const fn = block?.parent
      // A short declaration can redeclare a parameter in the function body, or a receive variable in its case.
      const initial = block?.type === 'block' && fn?.childForFieldName('body')?.id === block.id
        ? functionBinding(fn, name) : block && caseBinding(block, name)
      if (initial) return initial
      for (const stmt of parent.namedChildren) {
        if (stmt.startIndex >= child.startIndex) break
        const found = declaration(stmt, name, at.startIndex)
        if (found) return found  // subsequent short redeclarations retain the original type
      }
    } else if (['var_declaration', 'var_spec_list', 'const_declaration', 'type_declaration'].includes(parent.type)) {
      if (parent.parent?.type === 'source_file' || parent.parent?.parent?.type === 'source_file') continue
      const found = declaration(parent, name, at.startIndex)
      if (found) return found
    } else if (parent.type === 'for_clause' || parent.type === 'for_statement' || parent.type === 'if_statement' || parent.type.endsWith('switch_statement')) {
      const clause = parent.type === 'for_statement' ? parent.namedChildren.find(c => c.type === 'range_clause' || c.type === 'for_clause') : parent
      if (clause?.type === 'range_clause' && clause.endIndex <= at.startIndex && clause.children.some(c => c.type === ':=') && leftNames(clause).some(id => id.text === name)) return clause
      const init = clause?.childForFieldName('initializer')
      const found = init && declaration(init, name, at.startIndex)
      if (found) return found
    }
  }
}

function unparen(n: Node | undefined): Node | undefined {
  while (n?.type === 'parenthesized_expression') n = children(n)[0]
  return n
}

/** The named type in a signature, resolved at its declaration rather than at a later call. */
function signatureType(node: Node | null, declaration: Node) {
  if (node?.type === 'pointer_type') node = children(node)[0] ?? null
  if (node?.type === 'generic_type') node = node.childForFieldName('type')
  if (!node || (node.type !== 'type_identifier' && node.type !== 'qualified_type')) return
  const pkg = node.childForFieldName('package')
  const name = (node.childForFieldName('name') ?? node).text
  const qualifier = pkg?.text ?? name
  const generics = declaration.childForFieldName('type_parameters')
  if (children(generics).some(p => hasName(p, qualifier)) || goBinding(qualifier, node)) return
  if (declaration.childForFieldName('receiver')?.descendantsOfType('type_arguments').some(args =>
    args.descendantsOfType('type_identifier').some(t => t.text === qualifier))) return
  return { node, detail: { go_signature_type: name, ...(pkg ? { go_signature_package: pkg.text } : {}) } }
}

export function goMethodResult(method: Node) {
  let type = method.childForFieldName('result')
  if (!type || type.hasError) return
  if (type.type === 'parameter_list') {
    const results = children(type)
    if (results.length !== 1 || results[0]!.childrenForFieldName('name').length > 1) return
    type = results[0]!.childForFieldName('type')
  }
  return signatureType(type, method)
}

export function goSelectorType(binding: Node, name: string): Record<string, string> {
  let type = binding.childForFieldName('type')
  const receiver = binding.parent?.parent
  if (binding.type === 'parameter_declaration' && receiver?.type === 'method_declaration' &&
      receiver.childForFieldName('receiver')?.id === binding.parent?.id && !receiver.hasError) {
    if (type?.type === 'pointer_type') type = children(type)[0] ?? null
    if (type?.type === 'generic_type') type = type.childForFieldName('type')
    return type?.type === 'type_identifier' ? { go_receiver_type: type.text } : {}
  }
  if (binding.type === 'parameter_declaration' && receiver && !binding.hasError)
    return signatureType(type, receiver)?.detail ?? {}
  return goLiteralInitializer(binding, name)?.detail ?? {}
}

/** Named type and exact source span for a variable's direct composite-literal initializer. */
export function goLiteralInitializer(binding: Node, name: string) {
  if (binding.hasError || (binding.type !== 'short_var_declaration' && binding.type !== 'var_spec')) return
  const ids = binding.type === 'var_spec' ? binding.childrenForFieldName('name') : leftNames(binding)
  const values = children(binding.childForFieldName(binding.type === 'var_spec' ? 'value' : 'right'))
  if (ids.length !== values.length) return
  let value = unparen(values[ids.findIndex(id => id.text === name)])
  const pointer = value?.type === 'unary_expression' && value.childForFieldName('operator')?.type === '&'
  if (pointer) value = unparen(value?.childForFieldName('operand') ?? undefined)
  if (value?.type !== 'composite_literal') return
  const literal = value.childForFieldName('type')
  if (!literal) return
  // An explicitly typed variable can hold a concrete literal through an interface.
  const annotation = binding.childForFieldName('type')
  if (annotation && annotation.text !== (pointer ? '*' : '') + literal.text) return
  const type = literal.type === 'generic_type' ? literal.childForFieldName('type') : literal
  if (!type || (type.type !== 'type_identifier' && type.type !== 'qualified_type')) return
  const pkg = type.childForFieldName('package')
  const owner = type.childForFieldName('name') ?? type
  if (goBinding((pkg ?? owner).text, type)) return
  return { node: type, detail: { go_literal_type: owner.text, ...(pkg ? { go_literal_package: pkg.text } : {}) } }
}
