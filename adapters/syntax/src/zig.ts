import type { Node } from 'web-tree-sitter'

const containers = new Set(['struct_declaration', 'union_declaration', 'enum_declaration', 'opaque_declaration'])

/** A simple file import or a build-supplied module name. Escaped strings and computed paths are outside this rule. */
function imported(node: Node | undefined): string | undefined {
  if (node?.type !== 'builtin_function' || node.firstNamedChild?.text !== '@import') return
  const args = node.namedChildren.find(n => n.type === 'arguments')?.namedChildren.filter(n => n.type !== 'comment')
  const text = args?.[0]
  if (args?.length === 1 && text?.type === 'string' && text.namedChildCount === 1 && text.firstNamedChild?.type === 'string_content') return text.firstNamedChild.text
}

/** Only a literal import, a file-scope const bound to one, or a static declaration chain supplies a target.
 * An identifier introduced in a nested scope is conservatively left unbound throughout the file. */
export function zigCalls(root: Node) {
  const aliases = new Map<string, string>()
  const shadowed = new Set<string>()
  for (const n of root.descendantsOfType(['variable_declaration', 'function_declaration', 'parameter', 'payload'])) {
    if (n.type === 'payload') {
      for (const id of n.namedChildren.filter(c => c.type === 'identifier')) shadowed.add(id.text)
      continue
    }
    if (n.type === 'variable_declaration') {
      for (const keyword of n.children.filter(c => c.type === 'const' || c.type === 'var')) {
        const name = keyword.nextNamedSibling
        if (name?.type !== 'identifier') continue
        if (n.parent?.id !== root.id) shadowed.add(name.text)
        else if (keyword.type === 'const') {
          const mod = imported(n.children.find(c => c.type === '=')?.nextNamedSibling ?? undefined)
          if (mod) aliases.set(name.text, mod)
        }
      }
    } else if (n.parent?.id !== root.id) {
      const name = n.childForFieldName('name')
      if (name) shadowed.add(name.text)
    }
  }
  return (call: Node): Record<string, string> => {
    let base = call.childForFieldName('function')
    const parts: string[] = []
    while (base?.type === 'field_expression') {
      const member = base.childForFieldName('member')
      if (!member || !/^\w+$/.test(member.text)) return {}
      parts.unshift(member.text)
      base = base.childForFieldName('object')
    }
    if (!base) return {}
    if (base.type === 'builtin_function') {
      const mod = imported(base)
      return mod && parts.length ? { zig_module: mod, zig_name: parts.join('.') } : {}
    }
    if (base.type !== 'identifier' || !/^\w+$/.test(base.text) || shadowed.has(base.text)) return {}
    const mod = aliases.get(base.text)
    if (mod) return parts.length ? { zig_module: mod, zig_name: parts.join('.') } : {}
    // Container-local lookup also depends on the enclosing namespace.
    for (let p = call.parent; p; p = p.parent) if (containers.has(p.type)) return {}
    return { zig_name: [base.text, ...parts].join('.') }
  }
}
