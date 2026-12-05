// What a Go, Java, Rust or PHP call site says about its callee beyond the name (FR171 to FR176): the qualifier written before it, whether that
// qualifier is a variable declared in scope (which then hides a package or type of the same name), the type a Java variable is declared as, and whether the call is `new`.
// The core binds the name from these facts and the module graph; this file only reads syntax.
import type { Node } from 'web-tree-sitter'
import { csharpFacts } from './csharp-scope.js'
import { goBinding, goSelectorType } from './go-scope.js'
import { rubyReceiverType } from './ruby-scope.js'

export type CallFacts = Record<string, string>

const before = (a: Node, b: Node) => a.endIndex <= b.startIndex
/** A Java variable in scope at a node: the type node its declaration writes, null when it writes none (`var`, a lambda parameter, a varargs or multi-catch variable), undefined when no variable of that name is in scope. */
function javaBinding(name: string, at: Node): Node | null | undefined {
  const typed = (t: Node | null) => (t && t.text !== 'var' ? t : null)
  const declared = (s: Node): Node | null | undefined => (s.namedChildren.some((v) => v.type === 'variable_declarator' && v.childForFieldName('name')?.text === name) ? typed(s.childForFieldName('type')) : undefined)
  for (let child: Node = at, parent = at.parent; parent; child = parent, parent = parent.parent) {
    if (parent.type === 'block' || parent.type === 'switch_block_statement_group' || parent.type === 'constructor_body') {
      for (const s of parent.namedChildren) if (s.type === 'local_variable_declaration' && before(s, child)) { const t = declared(s); if (t !== undefined) return t }
    } else if (parent.type === 'method_declaration' || parent.type === 'constructor_declaration' || parent.type === 'lambda_expression') {
      const list = parent.childForFieldName('parameters')
      if (list?.type === 'identifier') { if (list.text === name) return null }
      else for (const p of list?.namedChildren ?? []) {
        if (p.type === 'identifier') { if (p.text === name) return null }
        else if ((p.childForFieldName('name') ?? p.namedChildren.find((c) => c.type === 'variable_declarator')?.childForFieldName('name'))?.text === name) return p.type === 'spread_parameter' ? null : typed(p.childForFieldName('type'))
      }
    } else if (parent.type === 'for_statement') {
      for (const i of parent.childrenForFieldName('init')) if (i?.type === 'local_variable_declaration') { const t = declared(i); if (t !== undefined) return t }
    } else if (parent.type === 'enhanced_for_statement') {
      if (parent.childForFieldName('name')?.text === name) return typed(parent.childForFieldName('type'))
    } else if (parent.type === 'catch_clause') {
      const c = parent.namedChildren.find((x) => x.type === 'catch_formal_parameter' && x.childForFieldName('name')?.text === name)
      const types = c?.namedChildren.find((x) => x.type === 'catch_type')?.namedChildren ?? []
      if (c) return types.length === 1 ? types[0]! : null
    } else if (parent.type === 'resource') {
      if (parent.childForFieldName('name')?.text === name) return typed(parent.childForFieldName('type'))
    } else if (parent.type === 'class_body') {
      for (const f of parent.namedChildren) if (f.type === 'field_declaration') { const t = declared(f); if (t !== undefined) return t }
    }
  }
  return undefined
}
/** The type a field of the innermost class around a node that declares it writes. */
function javaField(name: string, at: Node): Node | null | undefined {
  for (let p = at.parent; p; p = p.parent) {
    if (p.type !== 'class_body') continue
    for (const f of p.namedChildren) if (f.type === 'field_declaration' && f.namedChildren.some((v) => v.type === 'variable_declarator' && v.childForFieldName('name')?.text === name)) return f.childForFieldName('type')
    return undefined
  }
  return undefined
}
/** The class a Java declared type names, as written: `Box` of `Box<T>`, `a.b.C` of `a.b.C<T>`; none for a primitive, an array or a wildcard. */
function javaTypeName(t: Node | null | undefined): string | undefined {
  if (!t) return undefined
  if (t.type === 'generic_type') return javaTypeName(t.namedChildren.find((c) => c.type === 'type_identifier' || c.type === 'scoped_type_identifier'))
  return t.type === 'type_identifier' || t.type === 'scoped_type_identifier' ? t.text.replace(/\s/g, '') : undefined
}

/** An operand written as identifiers joined by dots, or null for anything else (a call result, an index, a literal). */
function chain(n: Node | null): string | null {
  if (!n) return null
  if (n.type === 'identifier' || n.type === 'this' || n.type === 'super') return n.text
  if (n.type === 'selector_expression') { const o = chain(n.childForFieldName('operand')); return o && n.childForFieldName('field') ? `${o}.${n.childForFieldName('field')!.text}` : null }
  if (n.type === 'field_access') { const o = chain(n.childForFieldName('object')); return o && n.childForFieldName('field') ? `${o}.${n.childForFieldName('field')!.text}` : null }
  if (n.type === 'parenthesized_expression' && n.namedChildCount === 1) return chain(n.namedChildren[0]!)
  return null
}

/** The facts of one call: `callee` is the name node, `call` the call expression (a Go call_expression, a Java method_invocation or object_creation_expression). */
export function callFacts(lang: string, call: Node, callee: Node, byteOffsets: Uint32Array): CallFacts {
  const facts = callFactsOf(lang, call, callee, byteOffsets)
  if (lang !== 'java' || call.type !== 'method_invocation') return facts
  // A Java call's arity, and the element type of each argument written `new T[...]`, decide between overloads (#1152).
  const args = (call.childForFieldName('arguments')?.namedChildren ?? []).filter((a) => !a.type.endsWith('comment'))
  const arrays = args.map((a) => (a.type === 'array_creation_expression' ? (a.childForFieldName('type')?.text.replace(/\s/g, '') ?? '') : ''))
  return { ...facts, argc: String(args.length), ...(arrays.some(Boolean) ? { arrays: arrays.join('|') } : {}) }
}
function callFactsOf(lang: string, call: Node, callee: Node, byteOffsets: Uint32Array): CallFacts {
  // A Rust path call names its qualifier as written before the last `::` (FR501).
  if (lang === 'rust') {
    // A path passed as an argument (`.map(Bucket::refs)`) is the call site itself: its qualifier is the path before its last name.
    if (call.type === 'scoped_identifier') return { form: 'value', qualifier: (call.childForFieldName('path')?.text ?? '').replace(/\s*::\s*/g, '::').replace(/\s+/g, ' ') }
    let fn = call.childForFieldName('function')
    // A turbofish (`a::f::<T>()`) belongs to the callee, so the qualifier is the path inside it (FR601).
    if (fn?.type === 'generic_function') fn = fn.childForFieldName('function')
    const path = fn?.type === 'scoped_identifier' ? fn.childForFieldName('path') : null
    // Spaces matter inside `<T as Trait>`, so only those around `::` go.
    return path ? { qualifier: path.text.replace(/\s*::\s*/g, '::').replace(/\s+/g, ' ') } : {}
  }
  // A PHP call names the namespace before the last `\` (`\` alone for the global one) or the scope before `::`, as written (FR851).
  if (lang === 'php') {
    const target = call.type === 'object_creation_expression' ? call.namedChildren[0] : call.childForFieldName(call.type === 'scoped_call_expression' ? 'scope' : 'function')
    const written = target?.text.replace(/\s/g, '') ?? ''
    const qualifier = call.type === 'scoped_call_expression' ? written : target?.type === 'qualified_name' ? written.slice(0, written.lastIndexOf('\\')) || '\\' : ''
    return { ...(call.type === 'object_creation_expression' ? { form: 'new' } : {}), ...(qualifier ? { qualifier } : {}) }
  }
  if (lang === 'csharp') return csharpFacts(call)
  // A Ruby call on a variable last assigned `C.new` is a call on a C.
  if (lang === 'ruby') { const type = rubyReceiverType(call); return type ? { receiver_type: type } : {} }
  if (lang !== 'go' && lang !== 'java') return {}
  if (call.type === 'object_creation_expression') {
    let type = call.childForFieldName('type')
    if (type?.type === 'generic_type') type = type.namedChildren[0] ?? null
    const qualifier = type?.type === 'scoped_type_identifier' ? type.text.replace(/\s/g, '').replace(/\.[^.]*$/, '') : ''
    return { form: 'new', ...(qualifier ? { qualifier } : {}) }
  }
  let operand: Node | null
  if (lang === 'go') {
    let fn = call.childForFieldName('function')
    while (fn?.type === 'parenthesized_expression' && fn.namedChildCount === 1) fn = fn.namedChildren[0]!
    operand = fn?.type === 'selector_expression' ? fn.childForFieldName('operand') : null
    while (operand?.type === 'parenthesized_expression') operand = operand.namedChildren.find(n => n.type !== 'comment') ?? null
    if (operand?.type === 'call_expression') return { receiver: 'expression', go_receiver_call_end: String(byteOffsets[operand.endIndex]) }
    if (fn?.type !== 'selector_expression') return goBinding(callee.text, call) ? { shadowed: 'local' } : {}
  } else {
    operand = call.childForFieldName('object')
    if (!operand) return {}
  }
  const q = chain(operand)
  if (q === null) return { receiver: 'expression' }
  const first = q.split('.')[0]!
  if (lang === 'go') {
    const binding = goBinding(first, call)
    return { qualifier: q, ...(binding ? { shadowed: 'local', ...(q === first ? goSelectorType(binding, first) : {}) } : {}) }
  }
  // A variable written as the receiver (`x.f()`, `this.x.f()`) has the type its declaration writes: the receiver's methods are that type's.
  const field = /^this\.(\w+)$/.exec(q)?.[1]
  const binding = first === 'this' || first === 'super' ? undefined : javaBinding(first, call)
  const type = javaTypeName(field ? javaField(field, call) : q === first ? binding : undefined)
  return { qualifier: q, ...(binding !== undefined ? { shadowed: 'local' } : {}), ...(type ? { receiver_type: type } : {}) }
}
