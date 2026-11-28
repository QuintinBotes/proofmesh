// Per-file facts for the lexical subset of Lua. Multiple bindings or writes anywhere in a chunk
// disqualify an identifier from name matching. This also rules out shadowed parameters and loops.
import type { Node } from 'web-tree-sitter'

export function luaBindings(root: Node) {
  const writes = new Map<string, Node[]>()
  const methods = new Map<string, Node[]>()
  const modifiedTables = new Set<string>()
  for (const n of root.descendantsOfType(['variable_list', 'parameters', 'for_numeric_clause', 'function_declaration'])) {
    for (const id of n.childrenForFieldName('name')) {
      if (n.type === 'function_declaration' && id.type === 'method_index_expression') {
        // A colon method introduces self even though no parameter node names it.
        writes.set('self', [...(writes.get('self') ?? []), n])
      }
      const table = id.childForFieldName('table')
      if (table?.type === 'identifier') {
        if (n.type === 'function_declaration') {
          const field = id.childForFieldName('method') ?? id.childForFieldName('field')
          if (field) {
            const key = table.text + '.' + field.text
            const declarations = methods.get(key)
            if (declarations) declarations.push(n)
            else methods.set(key, [n])
          }
        } else modifiedTables.add(table.text)
      }
      if (id.type !== 'identifier') continue
      const existing = writes.get(id.text)
      if (existing) existing.push(n)
      else writes.set(id.text, [n])
    }
  }
  function requiredModule(call: Node | null): string | undefined {
    if (call?.type !== 'function_call' || call.childForFieldName('name')?.text !== 'require' || writes.has('require')) return
    const args = call.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment')
    if (args?.length !== 1 || args[0]?.type !== 'string') return
    const name = args[0].childForFieldName('content')?.text
    if (name && /^[A-Za-z0-9_-]+(?:[./][A-Za-z0-9_-]+)*$/.test(name)) return name
  }
  function localDeclaration(name: string, at: Node): Node | undefined {
    const sites = writes.get(name)
    if (sites?.length !== 1) return
    const site = sites[0]!
    const declaration = site.type === 'function_declaration' ? site : site.parent?.parent
    if (declaration?.parent?.id !== root.id || declaration.firstChild?.type !== 'local' || declaration.startIndex > at.startIndex) return
    return declaration
  }
  function initializer(name: string, at: Node): Node | null {
    const declaration = localDeclaration(name, at)
    if (!declaration || declaration.endIndex > at.startIndex) return null
    const assignment = declaration.namedChildren.find(n => n.type === 'assignment_statement')
    const vars = assignment?.namedChildren.find(n => n.type === 'variable_list')
    const values = assignment?.namedChildren.find(n => n.type === 'expression_list')
    return vars?.namedChildCount === 1 && values?.namedChildCount === 1 ? values.firstNamedChild : null
  }
  function callee(call: Node): { local?: number; module?: string } {
    const name = call.childForFieldName('name')
    if (!name) return {}
    if (name.type === 'identifier') {
      const definition = localDeclaration(name.text, call)
      return definition?.type === 'function_declaration' ? { local: definition.startIndex } : {}
    }
    const receiver = name.childForFieldName('table')
    if (!receiver) return {}
    if (receiver.type === 'function_call') return { module: requiredModule(receiver) }
    if (receiver.type !== 'identifier') return {}
    const init = initializer(receiver.text, call)
    if (modifiedTables.has(receiver.text)) return {}
    if (init?.type === 'table_constructor') {
      const field = name.childForFieldName('method') ?? name.childForFieldName('field')
      const found = methods.get(receiver.text + '.' + field?.text)
      if (found?.length === 1 && found[0]!.parent?.id === root.id && found[0]!.startIndex <= call.startIndex) return { local: found[0]!.startIndex }
    }
    return { module: requiredModule(init) }
  }
  // A literal export connects its public field to the local declaration it actually names.
  const exports: Array<{ field: string; value: Node; local: number }> = []
  const returned = root.namedChildren.filter(n => n.type !== 'comment').at(-1)
  const otherExit = root.descendantsOfType('return_statement').some(n => {
    if (n.id === returned?.id) return false
    for (let p = n.parent; p; p = p.parent) if (p.type === 'function_definition' || p.type === 'function_declaration') return false
    return true
  })
  const values = !otherExit && returned?.type === 'return_statement' ? returned.namedChildren.find(n => n.type === 'expression_list') : null
  const table = values?.firstNamedChild
  if (values?.namedChildCount === 1 && table?.type === 'table_constructor') {
    const fields = table.namedChildren.filter(n => n.type === 'field')
    const keys = fields.map(f => f.childForFieldName('name')?.text)
    const staticKeys = fields.every(f => f.firstChild?.type !== '[') && new Set(keys).size === keys.length
    for (const field of staticKeys ? fields : []) {
      const key = field.childForFieldName('name'), value = field.childForFieldName('value')
      if (key?.type !== 'identifier' || field.firstChild?.type !== 'identifier' || value?.type !== 'identifier') continue
      const local = localDeclaration(value.text, value)
      if (local?.type === 'function_declaration') exports.push({ field: key.text, value, local: local.startIndex })
    }
  }
  const returnedTable = values?.namedChildCount === 1 && table?.type === 'identifier' && !modifiedTables.has(table.text) && initializer(table.text, table)?.type === 'table_constructor' ? table : undefined
  const tableDeclaration = returnedTable && localDeclaration(returnedTable.text, returnedTable)
  return { requiredModule, callee, exports, exportedTable: returnedTable && tableDeclaration ? { name: returnedTable, local: tableDeclaration.startIndex } : undefined }
}
