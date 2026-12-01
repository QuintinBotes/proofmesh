// Business-rule candidates (#605, FR5300 to FR5303): the checks that enforce a rule, read off the Tree-sitter tree with no model and
// no resolution, so every candidate is inferred. A guard is an `if` that throws or returns on a condition, a threshold compares a
// number or a named constant, a state check compares an enum member or a string, and a validator is a declared constraint
// (DataAnnotations, FluentValidation, class-validator, zod, pydantic). One request on stdin, one reply on stdout, then exit.
import { Parser, type Node } from 'web-tree-sitter'
import { byteOffsets, language } from './common.js'

export type Kind = 'validator' | 'guard' | 'threshold' | 'state'
export type Rule = { kind: Kind; enforcement: string; line: number; end_line: number; scope: [number, number]; text: string; target: string | null }
export type Request = { files: Array<{ text: string; language: 'csharp' | 'typescript' | 'tsx' | 'python' }>; deadline: number }
export type Reply = { files: Rule[][]; stopped: 'timeout' | null }

type Cls = 'threshold' | 'state' | 'other' | 'defensive'
const RANK: Record<Cls, number> = { threshold: 3, state: 2, other: 1, defensive: 0 }
const REL = new Set(['<', '>', '<=', '>='])
const EQ = new Set(['==', '!=', '===', '!==', 'is', 'is not'])
const LOGIC = new Set(['&&', '||', 'and', 'or'])
const COMMENT = new Set(['comment', 'line_comment', 'block_comment'])
/** A check on a null, a type or a missing argument defends the code; it states no business rule. */
const DEFENSIVE_THROW = /\b(NotImplemented\w*|ArgumentNullException)\b/

// ---------- conditions ----------
/** A condition split at && || and or, through parentheses and negations. */
function atoms(n: Node): Node[] {
  const t = n.type
  if (t === 'parenthesized_expression') return atoms(n.namedChildren[0] ?? n)
  if (t === 'binary_expression' || t === 'boolean_operator') {
    const op = n.childForFieldName('operator')?.text
    const l = n.childForFieldName('left'), r = n.childForFieldName('right')
    if (op && LOGIC.has(op) && l && r) return [...atoms(l), ...atoms(r)]
  }
  if ((t === 'unary_expression' || t === 'prefix_unary_expression' || t === 'not_operator') && /^(!|not\b)/.test(n.text)) return atoms(n.namedChildren.at(-1) ?? n)
  return [n]
}
type Operand = 'num' | 'str' | 'null' | 'bool' | 'const' | 'member' | 'typeof' | 'other'
function operand(n: Node): Operand {
  const t = n.text
  if (/^-?\d[\d_.]*[A-Za-z]?$/.test(t)) return 'num'
  if (/^(null|undefined|None|nullptr)$/.test(t)) return 'null'
  if (/^(true|false|True|False)$/.test(t)) return 'bool'
  if (/^@?\$?(""|''|``)$/.test(t)) return 'other'
  if (/^(@?\$?["'`]|[rbfuRBFU]{1,2}["'])/.test(t)) return 'str'
  if (/^[A-Z][A-Z0-9_]+$/.test(t)) return 'const'
  if (/^([A-Z]\w*\.)+[A-Z]\w*$/.test(t)) return 'member'
  if (/^(typeof |type\(|isinstance\()/.test(t) || n.type === 'typeof_expression') return 'typeof'
  return 'other'
}
/** Each comparison an atom makes, as [operator, left, right]; null when the atom is no comparison. */
function comparisons(a: Node): Array<[string, Node, Node]> | null {
  if (a.type === 'binary_expression') {
    const op = a.childForFieldName('operator')?.text, l = a.childForFieldName('left'), r = a.childForFieldName('right')
    return op && l && r && (REL.has(op) || EQ.has(op)) ? [[op, l, r]] : null
  }
  if (a.type === 'comparison_operator') {
    const ops = a.childrenForFieldName('operators').map((o) => o.text.replace(/\s+/g, ' ')), xs = a.namedChildren.filter((c) => !a.childrenForFieldName('operators').some((o) => o.id === c.id))
    return ops.map((op, i) => [op, xs[i]!, xs[i + 1]!] as [string, Node, Node])
  }
  return null
}
function classify(a: Node): { cls: Cls; named: boolean } {
  if (a.type === 'is_pattern_expression') {
    const p = (a.childForFieldName('pattern')?.text ?? '').replace(/^not\s+/, '')
    if (/^null$/.test(p)) return { cls: 'defensive', named: false }
    if (/^[<>]=?/.test(p)) return { cls: 'threshold', named: /^[<>]=?\s*([A-Z]\w*\.)*[A-Z][A-Z0-9_]*$/.test(p) }
    return /^([A-Z]\w*\.)+[A-Z]\w*$/.test(p) ? { cls: 'state', named: true } : { cls: 'other', named: false }
  }
  const cs = comparisons(a)
  if (!cs) {
    // Python's `x in (A, B)` is a membership of named states; any other non-comparison is a predicate, bar a bare name.
    const m = a.type === 'comparison_operator' ? null : /^(.+?)\s+(not\s+)?in\s+/.exec(a.text)
    return { cls: !m && (/^[A-Za-z_]\w*$/.test(a.text) || /^isinstance\(/.test(a.text)) ? 'defensive' : 'other', named: false }
  }
  let best: { cls: Cls; named: boolean } = { cls: 'defensive', named: false }
  for (const [op, l, r] of cs) {
    const k = [operand(l), operand(r)], has = (o: Operand) => k.includes(o)
    const named = has('const') || has('member')
    let cls: Cls
    if (has('null') || has('typeof')) cls = 'defensive'
    else if (REL.has(op)) cls = has('num') || named ? 'threshold' : 'other'
    else if (op === 'in' || op === 'not in') cls = has('str') || named || r.type === 'tuple' || r.type === 'list' || r.type === 'set' ? 'state' : 'other'
    else cls = has('num') ? 'threshold' : has('str') || named ? 'state' : 'other'
    if (RANK[cls] > RANK[best.cls]) best = { cls, named }
  }
  return best
}
/** The kind a condition enforces and whether it names a constant or an enum member; null when every part only defends. */
function condition(c: Node): { kind: Kind | null; named: boolean } {
  const all = atoms(c).map(classify)
  const top = all.reduce<Cls>((m, x) => (RANK[x.cls] > RANK[m] ? x.cls : m), 'defensive')
  const named = all.some((x) => x.named)
  return { kind: top === 'defensive' ? null : top === 'other' ? 'guard' : top, named }
}
/** What the body of an `if` ends in: a throw, or a return, from a body of one to three statements. */
function exit(body: Node): { how: 'throw' | 'return'; node: Node } | null {
  const stmts = body.type === 'block' || body.type === 'statement_block' ? body.namedChildren.filter((c) => !COMMENT.has(c.type)) : [body]
  const last = stmts.at(-1)
  if (!last || stmts.length > 3) return null
  if (last.type === 'throw_statement' || last.type === 'raise_statement') return { how: 'throw', node: last }
  return last.type === 'return_statement' ? { how: 'return', node: last } : null
}

// ---------- collection ----------
const ATTR = new Set(['Range', 'Required', 'StringLength', 'MaxLength', 'MinLength', 'Length', 'RegularExpression', 'EmailAddress', 'Phone', 'Url', 'CreditCard', 'Compare', 'AllowedValues', 'DeniedValues', 'Base64String', 'EnumDataType', 'FileExtensions'])
const CLASS_VALIDATOR = /^(Is(?!Optional$)[A-Z]\w*|Min|Max|Length|MinLength|MaxLength|Matches|Contains|NotContains|ArrayMinSize|ArrayMaxSize|ArrayNotEmpty|Validate)$/
const ZOD = new Set(['min', 'max', 'length', 'email', 'url', 'uuid', 'cuid', 'regex', 'int', 'positive', 'negative', 'nonnegative', 'nonpositive', 'gt', 'gte', 'lt', 'lte', 'multipleOf', 'startsWith', 'endsWith', 'includes', 'nonempty', 'enum', 'nativeEnum', 'literal', 'refine', 'superRefine', 'datetime', 'ip'])
const PY_VALIDATORS = new Set(['field_validator', 'validator', 'root_validator', 'model_validator', 'validates', 'validates_schema'])
const PY_CONSTRAINED = new Set(['conint', 'constr', 'confloat', 'conlist', 'condecimal', 'conset', 'confrozenset', 'conbytes', 'condate'])
const PY_FIELD_ARGS = new Set(['gt', 'ge', 'lt', 'le', 'min_length', 'max_length', 'pattern', 'regex', 'multiple_of', 'min_items', 'max_items', 'max_digits', 'decimal_places', 'unique_items'])

const lastName = (s: string) => s.slice(s.lastIndexOf('.') + 1).replace(/\(.*$/s, '')
const flat = (t: string) => t.replace(/\s*\n\s*\./g, '.').replace(/\s*\n\s*/g, ' ').trim().slice(0, 120)
/** The node `n` is the field `field` of. */
const isField = (parent: Node | null, field: string, n: Node) => parent?.childForFieldName(field)?.id === n.id

function collect(root: Node, lang: Request['files'][number]['language'], add: (r: Omit<Rule, 'line' | 'end_line' | 'text' | 'scope'> & { node: Node; anchor?: Node; head?: Node }) => void): void {
  const py = lang === 'python'
  const cursor = root.walk()
  for (;;) {
    const n = cursor.currentNode
    switch (n.type) {
      case 'if_statement': case 'elif_clause': {
        const cond = n.childForFieldName('condition'), body = n.childForFieldName('consequence')
        if (!cond || !body) break
        const c = condition(cond), e = exit(body)
        if (e && !(e.how === 'throw' && DEFENSIVE_THROW.test(e.node.text)) && c.kind && (e.how === 'throw' || c.kind === 'threshold' || c.kind === 'state')) add({ kind: c.kind, enforcement: e.how, target: null, node: n, head: body })
        // A branch on a named constant or enum member is a rule too, though it enforces nothing by itself (a discount past a limit).
        else if (!e && c.named && (c.kind === 'threshold' || c.kind === 'state')) add({ kind: c.kind, enforcement: 'branch', target: null, node: n, head: body })
        break
      }
      case 'attribute': {
        const name = lastName(n.childForFieldName('name')?.text ?? '').replace(/Attribute$/, '')
        const decl = n.parent?.parent
        if (!ATTR.has(name) || !decl || decl.type === 'compilation_unit') break
        add({ kind: 'validator', enforcement: 'attribute', target: decl.childForFieldName('name')?.text ?? null, node: n, anchor: decl })
        break
      }
      case 'invocation_expression': {
        const fn = n.childForFieldName('function')
        if (fn?.type !== 'identifier' || (fn.text !== 'RuleFor' && fn.text !== 'RuleForEach')) break
        let top = n, calls = 0
        while (top.parent?.type === 'member_access_expression' && isField(top.parent, 'expression', top) && top.parent.parent?.type === 'invocation_expression' && isField(top.parent.parent, 'function', top.parent)) { top = top.parent.parent; calls++ }
        const lambda = n.childForFieldName('arguments')?.descendantsOfType('lambda_expression')[0]
        if (calls) add({ kind: 'validator', enforcement: 'fluent', target: lambda?.childForFieldName('body')?.text.replace(/^\w+\./, '') ?? null, node: top })
        break
      }
      case 'decorator': {
        const call = n.namedChildren[0]
        if (!call) break
        const name = lastName(call.type === 'call_expression' || call.type === 'call' ? call.childForFieldName('function')?.text ?? '' : call.text)
        const decl = py ? n.parent?.childForFieldName('definition') : n.parent
        if (!decl) break
        if (py) {
          if (!PY_VALIDATORS.has(name)) break
          const arg = call.childForFieldName('arguments')?.namedChildren.find((a) => a.type === 'string')
          add({ kind: 'validator', enforcement: 'decorator', target: arg ? arg.text.replace(/^[rbfu]*["']+|["']+$/gi, '') : null, node: n, anchor: decl })
        } else if (CLASS_VALIDATOR.test(name)) add({ kind: 'validator', enforcement: 'decorator', target: (decl.childForFieldName('name') ?? decl.childForFieldName('pattern'))?.text ?? null, node: n, anchor: decl })
        break
      }
      case 'call_expression': {
        // zod: a chain from `z.<type>(...)` that names a constraint, once at its root.
        const fn = n.childForFieldName('function')
        if (py || fn?.type !== 'member_expression' || fn.childForFieldName('object')?.text !== 'z') break
        const names = [fn.childForFieldName('property')?.text ?? '']
        let top = n
        while (top.parent?.type === 'member_expression' && isField(top.parent, 'object', top) && top.parent.parent?.type === 'call_expression' && isField(top.parent.parent, 'function', top.parent)) { names.push(top.parent.childForFieldName('property')?.text ?? ''); top = top.parent.parent }
        if (!names.some((x) => ZOD.has(x))) break
        const p = top.parent
        add({ kind: 'validator', enforcement: 'schema', target: p?.type === 'pair' ? p.childForFieldName('key')?.text ?? null : p?.type === 'variable_declarator' ? p.childForFieldName('name')?.text ?? null : null, node: top })
        break
      }
      case 'call': {
        // pydantic: Field(...) with a constraint argument, or a constrained type such as conint(...).
        const name = lastName(n.childForFieldName('function')?.text ?? '')
        const args = n.childForFieldName('arguments')?.namedChildren ?? []
        if (!PY_CONSTRAINED.has(name) && !(name === 'Field' && args.some((a) => a.type === 'keyword_argument' && PY_FIELD_ARGS.has(a.childForFieldName('name')?.text ?? '')))) break
        let up: Node | null = n.parent
        while (up && up.type !== 'assignment' && up.type !== 'block') up = up.parent
        add({ kind: 'validator', enforcement: 'schema', target: up?.type === 'assignment' ? up.childForFieldName('left')?.text ?? null : null, node: n })
        break
      }
    }
    if (cursor.gotoFirstChild()) continue
    while (!cursor.gotoNextSibling()) if (!cursor.gotoParent()) { cursor.delete(); return }
  }
}

export async function rules(req: Request): Promise<Reply> {
  await Parser.init()
  const parsers = new Map<string, Parser>()
  const late = () => Date.now() > req.deadline
  const out: Rule[][] = []
  let stopped: 'timeout' | null = null
  for (const f of req.files) {
    const found: Rule[] = []
    out.push(found)
    if (stopped) continue
    let parser = parsers.get(f.language)
    if (!parser) { parser = new Parser(); parser.setLanguage(await language(f.language)); parsers.set(f.language, parser) }
    // Parsing stops at the deadline too: a huge or hostile file costs no more than the time asked for.
    const tree = parser.parse(f.text, null, { progressCallback: late as unknown as () => void })
    if (!tree) { stopped = 'timeout'; continue }
    try {
      let at: Uint32Array | null = null
      collect(tree.rootNode, f.language, (r) => {
        at ??= byteOffsets(f.text)
        const { node, anchor, head } = r
        const s = anchor ?? node
        found.push({ kind: r.kind, enforcement: r.enforcement, line: node.startPosition.row + 1, end_line: (head ?? node).endPosition.row + 1, scope: [at[s.startIndex]!, at[s.endIndex]!], text: flat(head ? f.text.slice(node.startIndex, head.startIndex) : node.text), target: r.target })
      })
    } finally { tree.delete() }
  }
  for (const p of parsers.values()) p.delete()
  return { files: out, stopped }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  process.stdout.write(JSON.stringify(await rules(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request)))
}
