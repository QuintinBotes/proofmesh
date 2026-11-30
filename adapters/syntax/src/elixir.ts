import type { Node } from 'web-tree-sitter'

const DEFS = new Set(['def', 'defp', 'defmacro', 'defmacrop', 'defdelegate', 'defguard', 'defguardp'])

/** A call site, not a definition head (`def area(x)`, also before `when`) or part of a module attribute such as a typespec. */
export function elixirCall(call: Node): boolean {
  const head = call.parent?.type === 'binary_operator' && call.parent.firstNamedChild?.equals(call) ? call.parent.parent : call.parent
  if (head?.type === 'arguments' && DEFS.has(head.parent?.childForFieldName('target')?.text ?? '')) return false
  for (let p = call.parent; p; p = p.parent) if (p.type === 'unary_operator' && p.child(0)?.text === '@') return false
  return true
}
