// Size and complexity of each function, method and constructor (#259, FR2300, FR2301), counted on the Tree-sitter tree whatever tier
// declared it, so a tier upgrade never moves a number. Raw measures, no score; docs/proofmesh/languages.md defines each one per language.
// One file per line on stdin, one answer per line on stdout. A file is only parsed, never run.
import readline from 'node:readline'
import { Parser, type Node } from 'web-tree-sitter'
import { byteOffsets, parser, send } from './common.js'

/** lines, statements, cyclomatic, max_nesting, params; null when the function cannot be measured (FR2301). */
type Metrics = [number, number, number, number, number] | null
type Mapping = {
  grammar?: (path: string) => string
  functions: string[]; statements: string[]; decisions: string[]; nesting: string[]
  /** Binary operators that each add a path. */
  logical?: string[]
  /** How many paths a decision node adds: a default case or a wildcard arm adds none. */
  weight?: (n: Node) => number
  /** A statement that no node type alone tells, asked only of a child of one of `statementParents`. */
  statement?: (n: Node) => boolean
  statementParents?: string[]
  params: (fn: Node) => number
}
const COMMENTS = new Set(['comment', 'line_comment', 'block_comment'])
const named = (n: Node | null) => (n ? n.namedChildren.filter((c) => !COMMENTS.has(c.type)) : [])
/** A loop or `if` header is no statement of the body: `for (let i = 0; ...)`, Go's `if x := f(); x`. */
const HEADER = new Set(['initializer', 'init', 'condition', 'increment', 'update', 'communication'])
const IFS = new Set(['if_statement', 'if_expression'])
const firstToken = (n: Node) => n.child(0)?.type
const last = (n: Node) => { for (let s = n.nextNamedSibling; s; s = s.nextNamedSibling) if (!COMMENTS.has(s.type)) return false; return true }

const TS: Mapping = {
  grammar: (p) => (/\.[mc]?ts$/i.test(p) ? 'typescript' : 'tsx'),
  functions: ['function_declaration', 'function_expression', 'function', 'generator_function_declaration', 'generator_function', 'arrow_function', 'method_definition'],
  statements: ['expression_statement', 'lexical_declaration', 'variable_declaration', 'return_statement', 'if_statement', 'for_statement', 'for_in_statement', 'while_statement', 'do_statement', 'switch_statement', 'try_statement', 'throw_statement', 'break_statement', 'continue_statement', 'debugger_statement'],
  decisions: ['if_statement', 'for_statement', 'for_in_statement', 'while_statement', 'do_statement', 'switch_case', 'catch_clause', 'ternary_expression'],
  nesting: ['if_statement', 'for_statement', 'for_in_statement', 'while_statement', 'do_statement', 'switch_statement', 'try_statement'],
  logical: ['&&', '||', '??'],
  // TypeScript's `this: T` types the receiver; it is no parameter.
  params: (fn) => fn.childForFieldName('parameter') ? 1 : named(fn.childForFieldName('parameters')).filter((p) => p.childForFieldName('pattern')?.type !== 'this').length,
}
const MAPPINGS: Record<string, Mapping> = {
  typescript: TS, javascript: TS,
  python: {
    functions: ['function_definition', 'lambda'],
    statements: ['expression_statement', 'return_statement', 'if_statement', 'for_statement', 'while_statement', 'try_statement', 'with_statement', 'raise_statement', 'pass_statement', 'break_statement', 'continue_statement', 'assert_statement', 'delete_statement', 'global_statement', 'nonlocal_statement', 'import_statement', 'import_from_statement', 'future_import_statement', 'match_statement', 'type_alias_statement'],
    decisions: ['if_statement', 'elif_clause', 'for_statement', 'while_statement', 'except_clause', 'except_group_clause', 'conditional_expression', 'boolean_operator', 'case_clause'],
    nesting: ['if_statement', 'for_statement', 'while_statement', 'try_statement', 'with_statement', 'match_statement'],
    weight: (n) => (n.type === 'case_clause' && named(n)[0]?.text === '_' ? 0 : 1),
    params: (fn) => named(fn.childForFieldName('parameters')).filter((p) => p.type !== 'positional_separator' && p.type !== 'keyword_separator').length,
  },
  go: {
    functions: ['function_declaration', 'method_declaration', 'func_literal'],
    statements: ['expression_statement', 'send_statement', 'inc_statement', 'dec_statement', 'assignment_statement', 'short_var_declaration', 'return_statement', 'go_statement', 'defer_statement', 'if_statement', 'for_statement', 'expression_switch_statement', 'type_switch_statement', 'select_statement', 'break_statement', 'continue_statement', 'goto_statement', 'fallthrough_statement', 'var_declaration', 'const_declaration', 'type_declaration'],
    decisions: ['if_statement', 'for_statement', 'expression_case', 'type_case', 'communication_case'],
    nesting: ['if_statement', 'for_statement', 'expression_switch_statement', 'type_switch_statement', 'select_statement'],
    logical: ['&&', '||'],
    // `a, b int` declares two; a parameter with no name, one. The receiver is no parameter.
    params: (fn) => named(fn.childForFieldName('parameters')).reduce((n, p) => n + Math.max(1, p.childrenForFieldName('name').length), 0),
  },
  java: {
    functions: ['method_declaration', 'constructor_declaration', 'compact_constructor_declaration', 'lambda_expression'],
    statements: ['expression_statement', 'local_variable_declaration', 'return_statement', 'if_statement', 'for_statement', 'enhanced_for_statement', 'while_statement', 'do_statement', 'try_statement', 'try_with_resources_statement', 'throw_statement', 'break_statement', 'continue_statement', 'yield_statement', 'synchronized_statement', 'assert_statement', 'explicit_constructor_invocation'],
    // A switch is a statement where it stands as one; elsewhere it is an expression.
    statement: (n) => n.type === 'switch_expression',
    statementParents: ['block', 'switch_block_statement_group'],
    decisions: ['if_statement', 'for_statement', 'enhanced_for_statement', 'while_statement', 'do_statement', 'catch_clause', 'ternary_expression', 'switch_label'],
    nesting: ['if_statement', 'for_statement', 'enhanced_for_statement', 'while_statement', 'do_statement', 'switch_expression', 'try_statement', 'try_with_resources_statement'],
    logical: ['&&', '||'],
    weight: (n) => (n.type === 'switch_label' && firstToken(n) === 'default' ? 0 : 1),
    params: (fn) => {
      const p = fn.childForFieldName('parameters')
      return !p ? 0 : p.type === 'identifier' ? 1 : named(p).filter((c) => c.type !== 'receiver_parameter').length
    },
  },
  csharp: {
    functions: ['method_declaration', 'constructor_declaration', 'destructor_declaration', 'operator_declaration', 'conversion_operator_declaration', 'local_function_statement', 'lambda_expression', 'anonymous_method_expression'],
    statements: ['expression_statement', 'local_declaration_statement', 'return_statement', 'if_statement', 'for_statement', 'foreach_statement', 'while_statement', 'do_statement', 'switch_statement', 'try_statement', 'throw_statement', 'break_statement', 'continue_statement', 'yield_statement', 'using_statement', 'lock_statement', 'checked_statement', 'unsafe_statement', 'fixed_statement', 'goto_statement'],
    decisions: ['if_statement', 'for_statement', 'foreach_statement', 'while_statement', 'do_statement', 'catch_clause', 'conditional_expression', 'switch_section', 'switch_expression_arm'],
    nesting: ['if_statement', 'for_statement', 'foreach_statement', 'while_statement', 'do_statement', 'switch_statement', 'try_statement'],
    logical: ['&&', '||', '??'],
    // One path per `case` label of a section; a switch expression's discard arm `_` is its default.
    weight: (n) => (n.type === 'switch_section' ? n.children.filter((c) => c.type === 'case').length : n.type === 'switch_expression_arm' && named(n)[0]?.type === 'discard' ? 0 : 1),
    // The grammar leaves a `params` array's type and name in the list itself, not in a parameter of its own.
    params: (fn) => {
      const p = fn.childForFieldName('parameters')
      if (!p) return 0
      if (p.type !== 'parameter_list') return 1
      return named(p).filter((c) => c.type === 'parameter').length + p.childrenForFieldName('name').length
    },
  },
  rust: {
    functions: ['function_item', 'closure_expression'],
    statements: ['expression_statement', 'let_declaration'],
    // A block's last expression, written with no semicolon, is a statement of its own.
    statement: (n) => last(n) && !['expression_statement', 'let_declaration', 'empty_statement'].includes(n.type) && !n.type.endsWith('_item') && !COMMENTS.has(n.type),
    statementParents: ['block'],
    decisions: ['if_expression', 'for_expression', 'while_expression', 'match_arm'],
    nesting: ['if_expression', 'for_expression', 'while_expression', 'loop_expression', 'match_expression'],
    logical: ['&&', '||'],
    weight: (n) => (n.type === 'match_arm' && n.childForFieldName('pattern')?.text === '_' ? 0 : 1),
    params: (fn) => named(fn.childForFieldName('parameters')).filter((c) => c.type !== 'attribute_item').length,
  },
}

type Sets = Record<'functions' | 'statements' | 'decisions' | 'nesting' | 'logical' | 'statementParents', Set<string>>
const operator = (n: Node) => n.childForFieldName('operator')?.type ?? n.children.find((x) => !x.isNamed)?.type ?? ''

/** The measures of one function node, or null when it has no body (an abstract or interface member) or the parse around it failed (FR2301). */
function measure(fn: Node, m: Mapping, sets: Sets): Metrics {
  if (fn.hasError || !fn.childForFieldName('body')) return null
  for (let p = fn.parent; p; p = p.parent) if (p.type === 'ERROR') return null
  let statements = 0, decisions = 0, deepest = 0
  // A cursor, not a Node per child: a Node crosses into WebAssembly on every property read.
  const c = fn.walk()
  // A nested function is measured in its own row and adds nothing here.
  const walk = (depth: number, parent: string) => {
    if (!c.gotoFirstChild()) return
    do {
      const type = c.nodeType
      if (!c.nodeIsNamed || sets.functions.has(type)) continue
      const field = c.currentFieldName
      if (!HEADER.has(field ?? '') && (sets.statements.has(type) || (sets.statementParents.has(parent) && m.statement!(c.currentNode)))) statements++
      if (sets.decisions.has(type)) decisions += m.weight?.(c.currentNode) ?? 1
      else if (type === 'binary_expression' && sets.logical.has(operator(c.currentNode))) decisions++
      // `else if` continues its chain at the same depth.
      const elseIf = IFS.has(type) && (parent === 'else_clause' || (IFS.has(parent) && field === 'alternative'))
      const d = sets.nesting.has(type) && !elseIf ? depth + 1 : depth
      if (d > deepest) deepest = d
      walk(d, type)
    } while (c.gotoNextSibling())
    c.gotoParent()
  }
  try { walk(0, fn.type) } catch { return null } finally { c.delete() }
  return [fn.endPosition.row - fn.startPosition.row + 1, statements, 1 + decisions, deepest, m.params(fn)]
}

type Request = { path: string; language: string; text: string; spans: Array<{ id: string; start_byte: number; end_byte: number; start_line: number }> }
type Fn = { node: Node; start: number; end: number; line: number }

/** Tree-sitter returns descendants in source order. Find the first one at or after a byte or line. */
function lowerBound(fns: Fn[], field: 'start' | 'line', value: number): number {
  let low = 0, high = fns.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (fns[mid]![field] < value) low = mid + 1
    else high = mid
  }
  return low
}

/**
 * Each span's function: of the function nodes that overlap it and lie inside it or start on its first line, the one it overlaps most,
 * the inner one on a tie. A declaration span with decorators, an export or a name-only span all find the same node.
 */
async function answer(req: Request): Promise<Record<string, Metrics>> {
  const m = MAPPINGS[req.language]
  const out: Record<string, Metrics> = {}
  if (!m) { for (const s of req.spans) out[s.id] = null; return out }
  const sets: Sets = { functions: new Set(m.functions), statements: new Set(m.statements), decisions: new Set(m.decisions), nesting: new Set(m.nesting), logical: new Set(m.logical ?? []), statementParents: new Set(m.statementParents ?? []) }
  const reader = await parser(m.grammar?.(req.path) ?? req.language)
  try {
    const tree = reader.parse(req.text)!
    try {
      const at = byteOffsets(req.text)
      const fns: Fn[] = tree.rootNode.descendantsOfType(m.functions).map((n) => ({ node: n, start: at[n.startIndex]!, end: at[n.endIndex]!, line: n.startPosition.row + 1 }))
      const measured = new Map<Fn, Metrics>()
      for (const s of req.spans) {
        let best: Fn | undefined, most = 0
        // A node starting before the span is eligible only on the span's first line.
        const from = Math.min(lowerBound(fns, 'start', s.start_byte), lowerBound(fns, 'line', s.start_line))
        for (let i = from; i < fns.length; i++) {
          const f = fns[i]!
          if (f.start >= s.end_byte) break
          const overlap = Math.min(f.end, s.end_byte) - Math.max(f.start, s.start_byte)
          if (overlap <= 0 || !((f.start >= s.start_byte && f.end <= s.end_byte) || f.line === s.start_line)) continue
          if (overlap > most || (overlap === most && best && f.end - f.start < best.end - best.start)) { best = f; most = overlap }
        }
        if (best && !measured.has(best)) measured.set(best, measure(best.node, m, sets))
        out[s.id] = best ? measured.get(best)! : null
      }
    } finally { tree.delete() }
  } finally { reader.delete() }
  return out
}

// One file at a time, in order: the parent reads one answer per request.
let queue = Parser.init()
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  queue = queue.then(async () => {
    let req: Request
    try { req = JSON.parse(line) } catch { return }
    try { send({ path: req.path, metrics: await answer(req) }) } catch { send({ path: req.path, metrics: Object.fromEntries(req.spans.map((s) => [s.id, null])) }) }
  })
})
