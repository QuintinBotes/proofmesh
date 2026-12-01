// Ruby calls with no receiver, no arguments and no parentheses (`options`, `halt`): the grammar reads one as a bare identifier, the same node as a local
// variable. It is a call when no variable of that name is in scope, which only the source can say: a parameter, an assignment before it, a block
// parameter, a rescue variable or a `for` variable in the method, block or lambda around it (a block sees the variables around it, a method,
// class or module does not). This file reads syntax only; binding the name to a method is the core's.
import type { Node } from 'web-tree-sitter'

const HARD = new Set(['method', 'singleton_method', 'class', 'module', 'singleton_class', 'program'])
const SOFT = new Set(['block', 'do_block', 'lambda'])
// A node an identifier names rather than reads: a definition, a parameter, an assignment target, a rescue variable.
const NAMING = /parameter|^(method_parameters|block_parameters|lambda_parameters|left_assignment_list|destructured_left_assignment|rest_assignment|exception_variable|alias|undef|keyword_pattern)$/

/** The names a scope binds, each with where it starts: its parameters and every target of an assignment, a rescue or a `for` inside it, nested blocks included. */
function bindings(scope: Node): Array<{ name: string; at: number }> {
  const out: Array<{ name: string; at: number }> = []
  const targets = (n: Node | null) => {
    if (!n) return
    if (n.type === 'identifier') out.push({ name: n.text, at: n.startIndex })
    else if (/^(left_assignment_list|destructured_left_assignment|rest_assignment|splat_parameter|hash_splat_parameter|block_parameter|destructured_parameter|optional_parameter|keyword_parameter)$/.test(n.type)) for (const c of n.namedChildren.slice(0, n.type === 'optional_parameter' || n.type === 'keyword_parameter' ? 1 : undefined)) targets(c)
  }
  const visit = (n: Node, own: boolean) => {
    if (n.type === 'assignment' || n.type === 'operator_assignment') targets(n.childForFieldName('left'))
    else if (/_parameters$/.test(n.type) && own) for (const c of n.namedChildren) targets(c)
    else if (n.type === 'exception_variable') for (const c of n.namedChildren) targets(c)
    else if (n.type === 'for') targets(n.childForFieldName('pattern'))
    for (const c of n.namedChildren) {
      // A parameter list of a nested method or class belongs to that scope.
      if (c !== n && HARD.has(c.type)) continue
      visit(c, own || !SOFT.has(n.type))
    }
  }
  visit(scope, true)
  return out
}

/** Identifiers read as method calls: no variable of that name is in scope where they stand. */
export function rubyBareCalls(root: Node): Node[] {
  const cache = new Map<number, Array<{ name: string; at: number }>>()
  const bound = (scope: Node) => { let b = cache.get(scope.id); if (!b) cache.set(scope.id, b = bindings(scope)); return b }
  const out: Node[] = []
  for (const n of root.descendantsOfType('identifier')) {
    const parent = n.parent
    if (!parent || NAMING.test(parent.type)) continue
    // A call's own method name, a definition's name, an assignment's target and a `for` variable are names, not reads.
    if ((parent.type === 'call' && parent.childForFieldName('method')?.equals(n)) || ((parent.type === 'method' || parent.type === 'singleton_method') && parent.childForFieldName('name')?.equals(n))) continue
    if ((parent.type === 'assignment' || parent.type === 'operator_assignment') && parent.childForFieldName('left')?.equals(n)) continue
    if (parent.type === 'for' && parent.childForFieldName('pattern')?.equals(n)) continue
    if (/^(__|_\d$|it$)/.test(n.text)) continue
    let local = false
    for (let p: Node | null = parent; p && !local; p = p.parent) {
      if (p.type === 'method' || p.type === 'singleton_method' || SOFT.has(p.type) || HARD.has(p.type)) local = bound(p).some((b) => b.name === n.text && b.at < n.startIndex)
      if (HARD.has(p.type)) break
    }
    if (!local) out.push(n)
  }
  return out
}

/** The assignments `x = ...` and `x ||= ...` of a scope, in order, nested blocks included, nested methods, classes and modules not. */
function assignments(scope: Node): Node[] {
  const out: Node[] = []
  const visit = (n: Node) => {
    if ((n.type === 'assignment' || n.type === 'operator_assignment') && n.childForFieldName('left')?.type === 'identifier') out.push(n)
    for (const c of n.namedChildren) if (!HARD.has(c.type)) visit(c)
  }
  visit(scope)
  return out
}

/**
 * The class a Ruby call's receiver is, when the receiver is a variable whose last assignment before the call is `C.new`: that constant as written.
 * A variable assigned anything else last has a type the syntax cannot say.
 */
export function rubyReceiverType(call: Node): string | undefined {
  const recv = call.childForFieldName('receiver')
  if (recv?.type !== 'identifier') return undefined
  let last: Node | undefined
  for (let p: Node | null = call.parent; p && !last; p = p.parent) {
    if (!SOFT.has(p.type) && !HARD.has(p.type)) continue
    last = assignments(p).filter((a) => a.childForFieldName('left')!.text === recv.text && a.endIndex <= recv.startIndex).at(-1)
    if (HARD.has(p.type)) break
  }
  const value = last?.childForFieldName('right')
  const made = value?.type === 'call' && value.childForFieldName('method')?.text === 'new' ? value.childForFieldName('receiver') : undefined
  return made && (made.type === 'constant' || made.type === 'scope_resolution') ? made.text.replace(/\s/g, '') : undefined
}
